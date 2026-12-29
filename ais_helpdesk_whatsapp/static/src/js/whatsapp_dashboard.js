/** @odoo-module **/

import { registry } from "@web/core/registry";
import { useService } from "@web/core/utils/hooks";

const { Component, hooks } = owl;
const { useState, useRef, onWillStart, onWillUnmount, onWillPatch, onPatched } = hooks;

const DEFAULT_POLL_INTERVAL_MS = 4000;
const STATUS_REFRESH_MS = 5 * 60 * 1000; // el estado de WhatsApp y de la IA se controla pocas veces por día
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // videos y documentos (MEDIA_MAX_BYTES del servicio)
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // las imágenes, 5 MB como Meta
// Lo que se puede mandar desde el tablero: imágenes JPG/PNG, videos MP4/3GP y PDF, Word, Excel, PowerPoint, texto o solicitudes de certificado (.csr).
const ATTACH_ACCEPT =
    "image/jpeg,image/png,video/mp4,video/3gpp,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csr";

const STATUS_PILL = {
    waiting_human: { label: "Espera a una persona", bg: "#FEF0D9", color: "#8A3B0C", border: "#F2C98A" },
    ai: { label: "Atiende la IA", bg: "#DDF1F4", color: "#0B5560", border: "#A9D8DF" },
    human: { label: "Atiende", bg: "#E1F3E8", color: "#17603B", border: "#A9D9BC" },
    closed: { label: "Cerrada", bg: "#ECE9EB", color: "#3F3A44", border: "#D2CCD3" },
};

const QUICK_REPLIES = ["Ya lo reviso", "¿Me pasás una captura?", "Quedó resuelto, gracias"];

// Orden de la lista: primero por estado (esperando > IA > persona > cerrada), y dentro de cada
// estado, de la más reciente a la más antigua.
const STATUS_ORDER = { waiting_human: 0, ai: 1, human: 2, closed: 3 };

// Sonidos del tablero, generados con la API de audio del navegador (sin archivos). "waiting": dos beeps
// suaves cuando una conversación pasa a esperar a una persona; "urgent": un tono más grave, fuerte y largo;
// "message": tres notas que suben (campanita), para un mensaje nuevo del cliente en una conversación tomada.
const SOUND_STORAGE_KEY = "ais_helpdesk_whatsapp.sound";
const SOUNDS = {
    waiting: { type: "sine", gain: 0.25, notes: [[880, 0, 0.16], [880, 0.24, 0.16]] },
    message: { type: "triangle", gain: 0.35, notes: [[1047, 0, 0.12], [1319, 0.12, 0.12], [1568, 0.24, 0.3]] },
    urgent: { type: "sawtooth", gain: 0.7, notes: [[440, 0, 0.3], [660, 0.3, 0.3], [440, 0.6, 0.3], [660, 0.9, 0.5]] },
};
let audioContext = null;

// Prepara el audio con un clic o una tecla del usuario: el navegador solo lo habilita así, y después los avisos
// (que llegan sin que nadie toque nada) ya pueden sonar.
export function unlockAudio() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return false;
        audioContext = audioContext || new AudioCtx();
        if (audioContext.state === "suspended") audioContext.resume();
        return audioContext.state === "running";
    } catch (error) {
        return false;
    }
}

export function playSound(kind) {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        audioContext = audioContext || new AudioCtx();
        // Sin un clic previo en la página el navegador deja el audio suspendido y no suena.
        if (audioContext.state === "suspended") audioContext.resume();
        const sound = SOUNDS[kind];
        const start = audioContext.currentTime + 0.02;
        for (const [freq, offset, duration] of sound.notes) {
            const osc = audioContext.createOscillator();
            const gain = audioContext.createGain();
            osc.type = sound.type;
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0.0001, start + offset);
            gain.gain.exponentialRampToValueAtTime(sound.gain, start + offset + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + duration);
            osc.connect(gain);
            gain.connect(audioContext.destination);
            osc.start(start + offset);
            osc.stop(start + offset + duration + 0.05);
        }
    } catch (error) {
        // Sin audio disponible, el tablero sigue funcionando sin sonido.
    }
}

export function readSoundPreference() {
    try {
        return window.localStorage.getItem(SOUND_STORAGE_KEY) !== "off";
    } catch (error) {
        return true;
    }
}

function todayLocal() {
    const d = new Date();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${month}-${day}`;
}

// Fecha calendario local (AAAA-MM-DD) de un instante ISO: es la misma que se muestra en la lista.
function localDay(iso) {
    const d = new Date(iso);
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${month}-${day}`;
}

function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Minúsculas y sin tildes, guardando a qué posición del texto original corresponde cada letra.
function fold(text) {
    let folded = "";
    const map = [];
    for (let i = 0; i < text.length; i++) {
        const piece = text[i].normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
        for (let j = 0; j < piece.length; j++) {
            map.push(i);
        }
        folded += piece;
    }
    return { folded, map };
}

// Posiciones [desde, hasta) de cada coincidencia de la búsqueda dentro del texto.
function findRanges(text, query) {
    const needle = fold(query).folded;
    if (!needle || !text) {
        return [];
    }
    const { folded, map } = fold(text);
    const ranges = [];
    let from = 0;
    let at = folded.indexOf(needle, from);
    while (at !== -1) {
        ranges.push([map[at], map[at + needle.length - 1] + 1]);
        from = at + needle.length;
        at = folded.indexOf(needle, from);
    }
    return ranges;
}

const GLOBAL_SEARCH_MIN_CHARS = 2;
const HISTORY_BATCH = 3; // conversaciones anteriores que se traen por vez
const GLOBAL_SEARCH_DELAY_MS = 350;

function initials(name) {
    const parts = (name || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length) {
        return "?";
    }
    return (parts[0][0] + (parts[1] ? parts[1][0] : "")).toUpperCase();
}

export class WhatsappDashboard extends Component {
    setup() {
        this.rpc = useService("rpc");
        this.action = useService("action");
        this.userService = useService("user");
        this.notifier = useService("ais_whatsapp_notifier");
        this.quickReplies = QUICK_REPLIES;
        this.state = useState({
            conversations: [],
            agentDisabled: false,
            budget: { exceeded: false, limit: 0, spent: 0 },
            loading: true,
            error: "",
            selectedId: null,
            searchQuery: "",
            globalMatches: {},
            panelQuery: "",
            panelIndex: 0,
            filterTab: "esperando",
            soundOn: readSoundPreference(),
            notifPermission: this.notifier.permission(),
            notifHelpOpen: false,
            dateFrom: todayLocal(),
            dateTo: todayLocal(),
            messages: [],
            messagesConversationId: null,
            history: [],
            historyRemaining: 0,
            historyLoading: false,
            historyError: "",
            messagesLoading: false,
            messagesError: "",
            replyText: "",
            replyBackup: null,
            replyTo: null,
            unreadMarker: null,
            improving: false,
            sending: false,
            attachmentName: "",
            attachmentPreview: "",
            attachmentSize: "",
            serviceProblems: [],
            actionError: "",
            actionPending: false,
            ticketInfo: null,
            now: Date.now(),
            startOpen: false,
            startPhone: "",
            startName: "",
            startTemplate: "",
            startParams: "",
            startTemplates: [],
            startTemplatesLoading: false,
            startTemplatesError: "",
            startTemplateName: "",
            startValues: [],
            startPartnerId: null,
            startPartnerQuery: "",
            startPartnerResults: [],
            startPartnerEmpty: false,
            startError: "",
            startSending: false,
            startTicketId: null,
            remoteOpen: false,
            remoteLoading: false,
            remoteError: "",
            remoteCompany: "",
            remoteDevices: [],
            remoteSessions: [],
            remoteConnecting: "",
            closeOpen: false,
            closeResolution: "",
            closeError: "",
            verifyOpen: false,
            returnAiOpen: false,
            verifyCompanyId: "",
            verifyCompanyQuery: "",
            verifyCompanies: [],
            verifyNombre: "",
            verifyError: "",
            verifyDone: "",
            myUserId: this.userService.userId,
            isAdmin: false,
            team: [],
            delegateOpen: false,
            delegateTo: "",
        });

        this.pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
        this.lastStatusAt = 0;
        // El archivo elegido para mandar va fuera del estado reactivo (OWL no puede envolver un File).
        this.pendingFile = null;
        this.fileInputRef = useRef("fileInput");
        this.replyInputRef = useRef("replyInput");
        this.focusReply = false; // tras enviar, el cursor vuelve al cuadro cuando este se rehabilita
        this.attachAccept = ATTACH_ACCEPT;
        // Estado de la lista en la actualización anterior, para sonar solo con lo que cambió (null = primera carga).
        this.previousStates = null;

        // Los mensajes nuevos bajan solos el scroll, salvo que se esté leyendo más arriba.
        this.messagesRef = useRef("messages");
        this.stickToBottom = true;
        this.lastScrolledId = null;
        this.pendingMatchScroll = false;
        this.keepScrollAnchor = null;
        this.globalSearchTimer = null;
        this.matchCache = { key: null, data: null };
        onWillPatch(() => {
            const el = this.messagesRef.el;
            if (el) {
                this.stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }
        });
        onPatched(() => {
            const input = this.replyInputRef.el;
            if (this.focusReply && input && !input.disabled) {
                this.focusReply = false;
                input.focus();
            }
            const el = this.messagesRef.el;
            if (!el) {
                this.lastScrolledId = null;
                return;
            }
            if (this.keepScrollAnchor) {
                // Se sumaron conversaciones anteriores arriba: se queda mirando lo mismo, no salta al final.
                const anchor = this.keepScrollAnchor;
                this.keepScrollAnchor = null;
                el.scrollTop = el.scrollHeight - anchor.height + anchor.top;
                this.lastScrolledId = this.state.selectedId;
                return;
            }
            if (this.state.panelQuery.trim()) {
                // Con una búsqueda en curso no se baja solo: se queda en la coincidencia elegida.
                if (this.pendingMatchScroll) {
                    this.pendingMatchScroll = false;
                    const mark = el.querySelector("mark.o_ais_whatsapp_match_current");
                    if (mark) {
                        mark.scrollIntoView({ block: "center" });
                    }
                }
            } else if (this.stickToBottom || this.lastScrolledId !== this.state.selectedId) {
                el.scrollTop = el.scrollHeight;
            }
            this.lastScrolledId = this.state.selectedId;
        });

        this.onFocusNotif = () => this.refreshNotifPermission();
        window.addEventListener("focus", this.onFocusNotif);
        onWillUnmount(() => window.removeEventListener("focus", this.onFocusNotif));

        onWillStart(async () => {
            await this.loadConfig();
            this.refreshStatus();
            await this.loadConversations();
            const params = this.props.action && this.props.action.params;
            if (params && params.conversation_id) {
                this.selectConversation(params.conversation_id);
            } else if (params && params.start_from_ticket) {
                this.openStartModal(params.start_from_ticket);
            }
            this.pollTimer = setInterval(() => this.poll(), this.pollIntervalMs);
        });

        this.clockTimer = setInterval(() => {
            this.state.now = Date.now();
        }, 30000);
        onWillUnmount(() => {
            this.notifier.setViewing(null);
            clearInterval(this.pollTimer);
            clearInterval(this.clockTimer);
            clearTimeout(this.globalSearchTimer);
        });
    }

    async loadConfig() {
        try {
            const config = await this.rpc("/ais_helpdesk_whatsapp/config", {});
            if (config.refresh_seconds > 0) {
                this.pollIntervalMs = config.refresh_seconds * 1000;
            }
            this.state.agentDisabled = Boolean(config.agent_disabled);
            this.state.budget = {
                exceeded: Boolean(config.budget_exceeded),
                limit: config.budget_limit || 0,
                spent: config.budget_spent || 0,
            };
            this.state.myUserId = config.user_id || this.state.myUserId;
            this.state.isAdmin = Boolean(config.is_admin);
        } catch (error) {
            // Se sigue con los valores por defecto si no se pudo leer la configuración.
        }
    }

    async refreshStatus() {
        this.lastStatusAt = Date.now();
        try {
            const result = await this.rpc("/ais_helpdesk_whatsapp/status", {});
            this.state.serviceProblems = (result && result.problems) || [];
        } catch (error) {
            // Es solo un aviso: si no se puede consultar, se deja el anterior.
        }
    }

    async poll() {
        if (Date.now() - this.lastStatusAt > STATUS_REFRESH_MS) {
            this.refreshStatus();
        }
        await this.loadConversations({ silent: true });
        if (this.state.selectedId) {
            await this.loadMessages({ silent: true });
        }
    }

    async loadConversations({ silent = false } = {}) {
        if (!silent) {
            this.state.loading = true;
            this.state.error = "";
        }
        try {
            const conversations = await this.rpc("/ais_helpdesk_whatsapp/conversations", {});
            conversations.sort((a, b) => {
                const order = (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
                if (order !== 0) return order;
                return (b.last_message_at || "").localeCompare(a.last_message_at || "");
            });
            this.notifyChanges(conversations);
            // Una conversación vieja a la que se llegó desde el historial puede no venir en la lista: se conserva.
            const selected = this.state.conversations.find((c) => c.id === this.state.selectedId);
            if (selected && !conversations.some((c) => c.id === selected.id)) {
                conversations.push(selected);
            }
            this.state.conversations = conversations;
        } catch (error) {
            if (!silent) {
                this.state.error = error.message || "No se pudo conectar con el servicio.";
            }
        } finally {
            this.state.loading = false;
        }
    }

    notifyChanges(conversations) {
        const previous = this.previousStates;
        const current = new Map();
        let becameWaiting = false;
        let becameUrgent = false;
        for (const c of conversations) {
            const waiting = c.status === "waiting_human";
            const urgent = waiting && Boolean(c.is_urgent);
            current.set(c.id, { waiting, urgent });
            if (previous) {
                const before = previous.get(c.id) || { waiting: false, urgent: false };
                becameWaiting = becameWaiting || (waiting && !before.waiting);
                becameUrgent = becameUrgent || (urgent && !before.urgent);
            }
        }
        this.previousStates = current;
        // La primera carga no suena (lo que ya esperaba). Con una urgencia suena solo su aviso.
        if (this.state.soundOn && becameUrgent) {
            playSound("urgent");
        } else if (this.state.soundOn && becameWaiting) {
            playSound("waiting");
        }
    }

    // Botón «Activar notificaciones»: pide el permiso del navegador (con un clic, que es lo que exige) o, si ya
    // quedó bloqueado, muestra cómo desbloquearlo.
    async enableNotifications() {
        if (this.state.notifPermission === "default") {
            this.state.notifPermission = await this.notifier.requestPermission();
            this.state.notifHelpOpen = this.state.notifPermission === "denied";
        } else {
            this.state.notifHelpOpen = !this.state.notifHelpOpen;
        }
    }

    // El permiso se cambia desde el candado del navegador: se relee al volver a la pestaña.
    refreshNotifPermission() {
        this.state.notifPermission = this.notifier.permission();
        if (this.state.notifPermission === "granted") {
            this.state.notifHelpOpen = false;
        }
    }

    toggleSound() {
        this.state.soundOn = !this.state.soundOn;
        try {
            window.localStorage.setItem(SOUND_STORAGE_KEY, this.state.soundOn ? "on" : "off");
        } catch (error) {
            // Si el navegador no guarda datos, la preferencia vale solo hasta recargar.
        }
        if (this.state.soundOn) {
            playSound("waiting"); // el clic también habilita el audio del navegador
        }
    }

    get byDateConversations() {
        const from = this.state.dateFrom;
        const to = this.state.dateTo;
        if (!from && !to) {
            return this.state.conversations;
        }
        return this.state.conversations.filter((c) => {
            if (!c.last_message_at) return false;
            // last_message_at viene en UTC: se pasa a la fecha local para que coincida con la que muestra la lista.
            const day = localDay(c.last_message_at);
            if (from && day < from) return false;
            if (to && day > to) return false;
            return true;
        });
    }

    get esperandoCount() {
        return this.byDateConversations.filter((c) => c.status === "waiting_human").length;
    }

    get iaCount() {
        return this.byDateConversations.filter((c) => c.status === "ai").length;
    }

    get personaCount() {
        return this.byDateConversations.filter((c) => c.status === "human").length;
    }

    get cerradasCount() {
        return this.byDateConversations.filter((c) => c.status === "closed").length;
    }

    get todasCount() {
        return this.byDateConversations.length;
    }

    setFilterTab(tab) {
        this.state.filterTab = tab;
    }

    resetDateToday() {
        const today = todayLocal();
        this.state.dateFrom = today;
        this.state.dateTo = today;
    }

    get filteredConversations() {
        const inTab = (c) => {
            if (this.state.filterTab === "esperando") return c.status === "waiting_human";
            if (this.state.filterTab === "ia") return c.status === "ai";
            if (this.state.filterTab === "persona") return c.status === "human";
            if (this.state.filterTab === "cerradas") return c.status === "closed";
            return true;
        };
        const query = this.state.searchQuery.trim().toLowerCase();
        if (!query) {
            return this.byDateConversations.filter(inTab);
        }
        // "#83": solo la conversación con ese número, en cualquier pestaña (respeta las fechas).
        if (query.startsWith("#")) {
            const number = query.slice(1).trim();
            return this.byDateConversations.filter((c) => String(c.id) === number);
        }
        // Un número corto (hasta 6 dígitos) también encuentra la conversación con ese número.
        const byNumber = /^\d{1,6}$/.test(query);
        // Una conversación con el texto en sus mensajes aparece sin importar la pestaña (sí respeta las fechas).
        return this.byDateConversations.filter((c) => {
            const contact = c.contact || {};
            const haystack = `${contact.company || ""} ${contact.profile_name || ""} ${contact.wa_id || ""}`.toLowerCase();
            return (
                (inTab(c) && haystack.includes(query)) ||
                this.state.globalMatches[c.id] ||
                (byNumber && String(c.id) === query)
            );
        });
    }

    statusPill(status) {
        return STATUS_PILL[status] || STATUS_PILL.closed;
    }

    statusLabel(conversation) {
        if (conversation.status === "human") {
            if (conversation.delegated_to_user_id && conversation.delegated_to_user_id === this.state.myUserId) {
                return `Te delegaron: ${conversation.delegated_by || "un compañero"}`;
            }
            return conversation.taken_by ? `Atiende ${conversation.taken_by}` : "Atiende una persona";
        }
        return this.statusPill(conversation.status).label;
    }

    contactName(conversation) {
        const contact = conversation.contact || {};
        return contact.profile_name || contact.wa_id;
    }

    // "Nombre - Empresa" (solo el nombre si todavía no hay empresa identificada).
    contactLabel(conversation) {
        const company = (conversation.contact && conversation.contact.company) || "";
        const name = this.contactName(conversation);
        return company ? `${name} - ${company}` : name;
    }

    nameInitials(name) {
        return initials(name);
    }

    initials(conversation) {
        const contact = conversation.contact || {};
        return initials(contact.profile_name || contact.company);
    }

    timeLabel(iso) {
        if (!iso) {
            return "";
        }
        return new Date(iso).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" });
    }

    // Estado de entrega de un mensaje saliente, según avisa Meta (solo hay para los mandados con el id guardado).
    deliveryLabel(message) {
        const labels = { sent: "✓ Enviado", delivered: "✓✓ Entregado", read: "✓✓ Leído" };
        if (message.delivery_status === "failed") {
            return "No entregado" + (message.delivery_error ? ": " + message.delivery_error : "");
        }
        return labels[message.delivery_status] || "";
    }

    dateTimeLabel(iso) {
        if (!iso) {
            return "";
        }
        const d = new Date(iso);
        const day = String(d.getDate()).padStart(2, "0");
        const month = String(d.getMonth() + 1).padStart(2, "0");
        return `${day}/${month} ${this.timeLabel(iso)}`;
    }

    async selectConversation(id) {
        this.state.selectedId = id;
        this.clearAttachment(); // un adjunto elegido en otra conversación no debe irse a esta
        this.openUnreadMarker(); // antes de darla por vista: se guarda desde dónde estaba sin leer
        this.notifier.setViewing(id); // la conversación abierta se da por vista (no suma al número ni avisa)
        this.state.delegateOpen = false;
        this.state.replyText = "";
        this.state.replyBackup = null;
        this.state.replyTo = null;
        this.state.ticketInfo = null;
        this.state.panelQuery = "";
        this.state.history = [];
        this.state.historyRemaining = 0;
        this.state.historyError = "";
        await this.loadMessages();
        this.loadHistoryCount(id);
        const globalQuery = this.state.searchQuery.trim();
        if (this.state.globalMatches[id] && globalQuery.length >= GLOBAL_SEARCH_MIN_CHARS) {
            // Viene de la búsqueda general: se abre con el mismo texto buscado y en la última coincidencia.
            this.state.panelQuery = globalQuery;
            this.state.panelIndex = Math.max(this.panelMatchData.total - 1, 0);
            this.pendingMatchScroll = true;
        }
        const conversation = this.selectedConversation;
        if (conversation && conversation.helpdesk_ticket_id) {
            this.loadTicketInfo(conversation.helpdesk_ticket_id);
        }
    }

    onSearchInput(ev) {
        // La lista se filtra al instante por cliente o número; en los mensajes se busca al dejar de escribir.
        this.state.searchQuery = ev.target.value;
        const query = this.state.searchQuery.trim();
        clearTimeout(this.globalSearchTimer);
        if (query.length < GLOBAL_SEARCH_MIN_CHARS || query.startsWith("#")) {
            this.state.globalMatches = {};
            return;
        }
        this.globalSearchTimer = setTimeout(() => this.runGlobalSearch(query), GLOBAL_SEARCH_DELAY_MS);
    }

    async runGlobalSearch(query) {
        try {
            const results = await this.rpc("/ais_helpdesk_whatsapp/messages/search", { q: query });
            if (this.state.searchQuery.trim() !== query) {
                return; // el texto cambió mientras tanto
            }
            const matches = {};
            for (const result of results) {
                matches[result.conversation_id] = result;
            }
            this.state.globalMatches = matches;
        } catch (error) {
            this.state.globalMatches = {};
        }
    }

    matchLabel(conversation) {
        const match = this.state.globalMatches[conversation.id];
        if (!match) {
            return "";
        }
        return `${match.matches} ${match.matches === 1 ? "coincidencia" : "coincidencias"}: ${match.snippet}`;
    }

    // Coincidencias de la búsqueda interna, por mensaje y en total (con caché: se pide varias veces por dibujado).
    get panelMatchData() {
        const query = this.state.panelQuery.trim();
        const messages = this.state.messages;
        const last = messages.length ? messages[messages.length - 1].id : 0;
        const key = `${query}|${messages.length}|${last}`;
        if (this.matchCache.key === key) {
            return this.matchCache.data;
        }
        const byMessage = {};
        let total = 0;
        if (query) {
            for (const message of messages) {
                const ranges = findRanges(message.body, query);
                if (ranges.length) {
                    byMessage[message.id] = { ranges, first: total };
                    total += ranges.length;
                }
            }
        }
        this.matchCache = { key, data: { byMessage, total } };
        return this.matchCache.data;
    }

    get panelCounter() {
        const total = this.panelMatchData.total;
        return total ? `${Math.min(this.state.panelIndex, total - 1) + 1} de ${total}` : "Sin resultados";
    }

    // Texto del mensaje ya escapado, con las coincidencias marcadas (la actual, más fuerte).
    bodyHtml(message) {
        const body = message.body || "";
        const info = this.panelMatchData.byMessage[message.id];
        if (!info) {
            return escapeHtml(body);
        }
        const current = Math.min(this.state.panelIndex, this.panelMatchData.total - 1);
        let html = "";
        let at = 0;
        info.ranges.forEach(([from, to], i) => {
            const cls = info.first + i === current ? "o_ais_whatsapp_match_current" : "o_ais_whatsapp_match";
            html += escapeHtml(body.slice(at, from)) + `<mark class="${cls}">${escapeHtml(body.slice(from, to))}</mark>`;
            at = to;
        });
        return html + escapeHtml(body.slice(at));
    }

    onPanelQueryInput(ev) {
        this.state.panelQuery = ev.target.value;
        // Se arranca por la coincidencia más reciente, como en WhatsApp.
        this.state.panelIndex = Math.max(this.panelMatchData.total - 1, 0);
        this.pendingMatchScroll = true;
    }

    onPanelQueryKeydown(ev) {
        if (ev.key === "Enter") {
            ev.preventDefault();
            this.goToMatch(ev.shiftKey ? 1 : -1);
        } else if (ev.key === "Escape") {
            this.clearPanelSearch();
        }
    }

    goToMatch(delta) {
        const total = this.panelMatchData.total;
        if (!total) {
            return;
        }
        this.state.panelIndex = (Math.min(this.state.panelIndex, total - 1) + delta + total) % total;
        this.pendingMatchScroll = true;
        this.render();
    }

    clearPanelSearch() {
        this.state.panelQuery = "";
        this.state.panelIndex = 0;
    }

    async loadTicketInfo(ticketId) {
        try {
            this.state.ticketInfo = await this.rpc(`/ais_helpdesk_whatsapp/tickets/${ticketId}`, {});
        } catch (error) {
            this.state.ticketInfo = null;
        }
    }

    async loadMessages({ silent = false } = {}) {
        const id = this.state.selectedId;
        if (!silent) {
            this.state.messagesLoading = true;
            this.state.messagesError = "";
        }
        try {
            const messages = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/messages`, {});
            // Si mientras tanto se eligió otra conversación, esta respuesta ya no corresponde: se descarta.
            if (id === this.state.selectedId) {
                this.state.messages = messages;
                this.state.messagesConversationId = id;
                this.updateUnreadMarker();
            }
        } catch (error) {
            if (!silent) {
                this.state.messagesError = error.message || "No se pudo leer la conversación.";
            }
        } finally {
            this.state.messagesLoading = false;
        }
    }

    // Cuántas conversaciones anteriores tiene este número (no las trae: eso es a pedido).
    async loadHistoryCount(id) {
        try {
            const result = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/history`, { limit: 0 });
            if (id === this.state.selectedId) {
                this.state.historyRemaining = (result && result.total) || 0;
            }
        } catch (error) {
            // Es un extra: si el servicio es más viejo o no responde, simplemente no se ofrece el historial.
            this.state.historyRemaining = 0;
        }
    }

    // Trae la siguiente tanda de conversaciones anteriores (de la más reciente a la más vieja) y las pone arriba.
    async loadMoreHistory() {
        const id = this.state.selectedId;
        if (!id || this.state.historyLoading) {
            return;
        }
        this.state.historyLoading = true;
        this.state.historyError = "";
        const oldest = this.state.history.length ? this.state.history[0].id : null;
        try {
            const result = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/history`, {
                before: oldest,
                limit: HISTORY_BATCH,
            });
            if (id !== this.state.selectedId) {
                return;
            }
            const el = this.messagesRef.el;
            this.keepScrollAnchor = el ? { height: el.scrollHeight, top: el.scrollTop } : null;
            this.state.history = [...result.conversations, ...this.state.history];
            this.state.historyRemaining = Math.max((result.total || 0) - result.conversations.length, 0);
        } catch (error) {
            this.state.historyError = error.message || "No se pudo cargar el historial.";
        } finally {
            this.state.historyLoading = false;
        }
    }

    // Mensajes que se dibujan: las conversaciones anteriores (solo lectura, con su separador) y la actual.
    // A quien tiene la conversación se le da por leída al abrirla: se recuerda desde dónde estaba sin leer para
    // seguir señalándolo mientras esté en ella.
    openUnreadMarker() {
        const c = this.selectedConversation;
        const mine = c && c.taken_by_user_id === this.state.myUserId && c.owner_read_message_id !== null;
        this.state.unreadMarker = mine ? { id: c.id, after: c.owner_read_message_id, upTo: null, seen: null } : null;
    }

    updateUnreadMarker() {
        const c = this.selectedConversation;
        if (!c || c.taken_by_user_id !== this.state.myUserId || !this.state.messages.length) {
            return;
        }
        const last = Math.max(...this.state.messages.map((m) => m.id));
        let marker = this.state.unreadMarker;
        if (!marker || marker.id !== c.id) {
            // La tomó estando abierta: no hay nada sin leer todavía.
            this.state.unreadMarker = { id: c.id, after: last, upTo: last, seen: last };
        } else if (marker.upTo === null) {
            marker.upTo = marker.seen = last;
        } else if (this.notifier.isLooking()) {
            marker.seen = last; // lo que llega mientras la mira no es «sin leer»
        } else if (last > marker.seen) {
            // Llegó algo con la ventana oculta: la línea pasa a marcar desde lo último que vio.
            if (marker.upTo <= marker.seen) {
                marker.after = marker.seen;
            }
            marker.upTo = last;
        }
    }

    // Mensajes del cliente sin leer por quien tiene la conversación abierta en el tablero.
    get unreadIds() {
        const c = this.selectedConversation;
        if (!c || c.status !== "human" || !c.taken_by_user_id) {
            return new Set();
        }
        let after = c.owner_read_message_id;
        let upTo = Infinity;
        if (c.taken_by_user_id === this.state.myUserId) {
            const marker = this.state.unreadMarker;
            if (!marker || marker.id !== c.id || marker.upTo === null) {
                return new Set();
            }
            ({ after, upTo } = marker);
        } else if (!c.unread_count) {
            return new Set();
        }
        if (after === null || after === undefined) {
            return new Set();
        }
        const unread = this.state.messages.filter(
            (m) => m.sender === "customer" && m.msg_type !== "reaction" && m.id > after && m.id <= upTo
        );
        return new Set(unread.map((m) => m.id));
    }

    get timeline() {
        const items = [];
        for (const conversation of this.state.history) {
            items.push({ separator: true, key: `sep-${conversation.id}`, conversation });
            for (const message of conversation.messages) {
                items.push({ ...message, key: `h-${conversation.id}-${message.id}`, historic: true, conv: conversation });
            }
        }
        if (this.state.history.length) {
            items.push({ separator: true, current: true, key: "sep-current" });
        }
        const unread = this.unreadIds;
        for (const message of this.state.messages) {
            items.push({ ...message, key: `m-${message.id}`, unread: unread.has(message.id) });
        }
        return items;
    }

    // Va a una conversación anterior para atenderla ahí (se responde como siempre; si está cerrada, "Reabrir").
    goToConversation(conversation) {
        if (!this.state.conversations.some((c) => c.id === conversation.id)) {
            const { messages, ...summary } = conversation;
            this.state.conversations.push(summary);
        }
        return this.selectConversation(conversation.id);
    }

    openTicketById(ticketId) {
        if (!ticketId) {
            return;
        }
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "helpdesk.ticket",
            res_id: ticketId,
            views: [[false, "form"]],
            target: "current",
        });
    }

    onAttachClick() {
        if (this.fileInputRef.el) {
            this.fileInputRef.el.click();
        }
    }

    onFileSelected(ev) {
        const file = ev.target.files && ev.target.files[0];
        ev.target.value = "";
        if (file) {
            this.attachFile(file);
        }
    }

    // Ctrl+V de una captura: la imagen del portapapeles queda como adjunto. El texto se pega como siempre.
    onReplyPaste(ev) {
        const items = Array.from((ev.clipboardData && ev.clipboardData.items) || []);
        const item = items.find((i) => i.kind === "file" && i.type.startsWith("image/"));
        const image = item && item.getAsFile();
        if (!image) {
            return;
        }
        ev.preventDefault();
        const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
        const extension = image.type === "image/jpeg" ? "jpg" : image.type.split("/")[1];
        this.attachFile(new File([image], `captura-${stamp}.${extension}`, { type: image.type }));
    }

    attachFile(file) {
        this.clearAttachment();
        this.state.replyTo = null; // la cita funciona solo en las respuestas de texto
        const isImage = (file.type || "").startsWith("image/");
        const limit = isImage ? MAX_IMAGE_BYTES : MAX_UPLOAD_BYTES;
        if (file.size > limit) {
            this.state.messagesError =
                (isImage ? "Las imágenes pueden pesar hasta 5 MB" : "Los videos y documentos pueden pesar hasta 15 MB") +
                " (este pesa " + (file.size / 1048576).toFixed(1) + " MB).";
            return;
        }
        this.state.messagesError = "";
        this.pendingFile = file;
        this.state.attachmentPreview = isImage ? URL.createObjectURL(file) : "";
        this.state.attachmentName = file.name;
        this.state.attachmentSize = file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + " MB" : Math.ceil(file.size / 1024) + " KB";
    }

    clearAttachment() {
        this.pendingFile = null;
        if (this.state.attachmentPreview) {
            URL.revokeObjectURL(this.state.attachmentPreview);
        }
        this.state.attachmentPreview = "";
        this.state.attachmentName = "";
        this.state.attachmentSize = "";
    }

    async sendAttachment() {
        const id = this.state.selectedId;
        const file = this.pendingFile;
        if (!file || !id || this.state.sending) {
            return;
        }
        this.state.sending = true;
        this.state.messagesError = "";
        try {
            const form = new FormData();
            form.append("csrf_token", odoo.csrf_token);
            form.append("file", file);
            form.append("caption", this.state.replyText.trim());
            const response = await fetch(`/ais_helpdesk_whatsapp/conversations/${id}/reply_media`, {
                method: "POST",
                body: form,
                credentials: "same-origin",
            });
            let data = {};
            try {
                data = await response.json();
            } catch (error) {
                data = { error: "El servidor devolvió una respuesta inesperada al mandar el archivo." };
            }
            if (!response.ok || data.error) {
                throw new Error(data.error || "No se pudo mandar el archivo.");
            }
            this.clearAttachment();
            this.state.replyText = "";
            await this.loadMessages();
            if (data.warning) {
                this.state.messagesError = data.warning;
            }
        } catch (error) {
            this.state.messagesError = error.message || "No se pudo mandar el archivo.";
        } finally {
            this.state.sending = false;
            this.focusReply = true;
        }
    }

    async sendReply(text) {
        if (text === undefined && this.pendingFile) {
            return this.sendAttachment();
        }
        const body = (text !== undefined ? text : this.state.replyText).trim();
        const id = this.state.selectedId;
        if (!body || !id || this.state.sending) {
            return;
        }
        this.state.sending = true;
        this.state.messagesError = "";
        try {
            const params = { text: body };
            if (this.state.replyTo) {
                params.reply_to_message_id = this.state.replyTo.id;
            }
            await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/reply`, params);
            this.state.unreadMarker = null; // ya respondió: la línea de «sin leer» no hace falta
            this.state.replyText = "";
            this.state.replyBackup = null;
            this.state.replyTo = null;
            await this.loadMessages();
        } catch (error) {
            this.state.messagesError = error.message || "No se pudo mandar la respuesta.";
        } finally {
            this.state.sending = false;
            this.focusReply = true;
        }
    }

    // Pide a la IA que reescriba el borrador con mejores expresiones sin perder el hilo. No lo envía: lo deja en el
    // cuadro para revisarlo, y guarda el texto original por si se quiere volver atrás.
    async improveReply() {
        const original = this.state.replyText;
        const id = this.state.selectedId;
        if (!original.trim() || !id || this.state.improving || this.state.sending) {
            return;
        }
        this.state.improving = true;
        this.state.messagesError = "";
        try {
            const result = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/improve`, { text: original });
            if (this.state.selectedId === id && result && result.text) {
                this.state.replyBackup = original;
                this.state.replyText = result.text;
            }
        } catch (error) {
            this.state.messagesError = error.message || "No se pudo mejorar el texto.";
        } finally {
            this.state.improving = false;
        }
    }

    undoImprove() {
        if (this.state.replyBackup !== null) {
            this.state.replyText = this.state.replyBackup;
            this.state.replyBackup = null;
        }
    }

    // Responder citando un mensaje, como en WhatsApp: la barra sobre el cuadro muestra a quién se cita.
    startReplyTo(message) {
        this.state.replyTo = { id: message.id, sender: message.sender, preview: this.quotePreview(message) };
    }

    cancelReplyTo() {
        this.state.replyTo = null;
    }

    quotePreview(message) {
        const labels = { image: "📷 Imagen", video: "🎬 Video", audio: "🎤 Nota de voz", document: "📄 Documento", sticker: "Sticker" };
        return (message.body || "").replace(/\s+/g, " ").trim().slice(0, 100) || labels[message.msg_type] || "";
    }

    quoteAuthor(sender) {
        return this.senderLabel(sender, this.selectedConversation || {});
    }

    sendQuickReply(text) {
        return this.sendReply(text);
    }

    onReplyKeydown(ev) {
        if (ev.key === "Enter" && !ev.shiftKey) {
            ev.preventDefault();
            this.sendReply();
        }
    }

    senderClass(sender) {
        if (sender === "customer") return "customer";
        if (sender === "human") return "human";
        return "ai";
    }

    senderLabel(sender, conversation) {
        if (sender === "customer") return this.contactLabel(conversation);
        if (sender === "human") return conversation.taken_by || "Persona";
        return "IA";
    }

    mediaUrl(message) {
        // Con el id de la conversación a la que pertenecen los mensajes que se ven, no el de la recién elegida.
        // Un mensaje del historial se pide con el id de su propia conversación.
        const conversationId = message.historic
            ? message.conversation_id
            : this.state.messagesConversationId || this.state.selectedId;
        return `/ais_helpdesk_whatsapp/conversations/${conversationId}/messages/${message.id}/media`;
    }

    get selectedConversation() {
        return this.state.conversations.find((c) => c.id === this.state.selectedId) || null;
    }

    // La conversación tomada es solo de quien la tomó, hasta que la devuelva o la delegue.
    get ownedByOther() {
        const c = this.selectedConversation;
        return !!c && c.status === "human" && !!c.taken_by_user_id && c.taken_by_user_id !== this.state.myUserId;
    }

    get isMine() {
        const c = this.selectedConversation;
        return !!c && c.status === "human" && !this.ownedByOther;
    }

    get canReply() {
        return this.isMine;
    }

    // Pasadas 24 h del último mensaje del cliente no se puede escribir texto libre, solo plantilla.
    get canWrite() {
        return this.canReply && !this.needsTemplate;
    }

    get canTake() {
        const status = this.selectedConversation && this.selectedConversation.status;
        return status === "ai" || status === "waiting_human";
    }

    get canReturnToAi() {
        return this.isMine;
    }

    get canClose() {
        const c = this.selectedConversation;
        return !!c && c.status !== "closed" && !this.ownedByOther;
    }

    get incomingDelegation() {
        const c = this.selectedConversation;
        return !!c && !!c.delegated_to_user_id && c.delegated_to_user_id === this.state.myUserId;
    }

    get outgoingDelegation() {
        const c = this.selectedConversation;
        return this.isMine && !!c.delegated_to_user_id;
    }

    get urgentWaiting() {
        return this.state.conversations
            .filter((c) => c.status === "waiting_human" && c.is_urgent)
            .sort((a, b) => String(a.last_message_at || "").localeCompare(String(b.last_message_at || "")));
    }

    get myDelegations() {
        return this.state.conversations.filter(
            (c) => c.status === "human" && c.delegated_to_user_id && c.delegated_to_user_id === this.state.myUserId
        );
    }

    get pauseRemainingLabel() {
        const until = this.selectedConversation && this.selectedConversation.ai_paused_until;
        if (!until) {
            return "";
        }
        const diffMs = new Date(until).getTime() - this.state.now;
        if (diffMs <= 0) {
            return "en cualquier momento";
        }
        const totalMin = Math.round(diffMs / 60000);
        const h = Math.floor(totalMin / 60);
        const m = totalMin % 60;
        return h > 0 ? `${h} h ${m} min` : `${m} min`;
    }

    async runAction(route, extraParams = {}) {
        const id = this.state.selectedId;
        if (!id || this.state.actionPending) {
            return;
        }
        this.state.actionPending = true;
        this.state.actionError = "";
        try {
            await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/${route}`, extraParams);
            await this.loadConversations();
            if (this.state.selectedId) {
                await this.loadMessages();
            }
            // El ticket pudo cambiar de etapa (p. ej. al cerrar la conversación): se vuelve a leer para que "Reabrir" no quede viejo.
            const current = this.selectedConversation;
            if (current && current.helpdesk_ticket_id) {
                await this.loadTicketInfo(current.helpdesk_ticket_id);
            }
        } catch (error) {
            this.state.actionError = error.message || "No se pudo completar la acción.";
        } finally {
            this.state.actionPending = false;
        }
    }

    // Una conversación cerrada se puede reabrir si su ticket sigue sin resolver (error, urgencia, nuevo requerimiento...)
    // o si no tiene ticket (el cliente no avisó que su consulta quedó sin resolver).
    get canReopen() {
        const c = this.selectedConversation;
        if (!c || c.status !== "closed") {
            return false;
        }
        if (!c.helpdesk_ticket_id) {
            return true;
        }
        const ticket = this.state.ticketInfo;
        return !!ticket && ticket.closed === false;
    }

    reopenConversation() {
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        return this.runAction("reopen", { ticket_id: ticketId });
    }

    // Pasadas 24 h del último mensaje del cliente, WhatsApp solo deja mandar una plantilla.
    get needsTemplate() {
        const c = this.selectedConversation;
        return !!c && c.status === "human" && c.window_open === false;
    }

    sendTemplateToConversation() {
        const c = this.selectedConversation;
        this.openStartModal({
            phone: c.contact.wa_id,
            profile_name: c.contact.profile_name || c.contact.company || "",
            ticket_id: c.helpdesk_ticket_id,
        });
    }

    takeConversation() {
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        return this.runAction("take", { ticket_id: ticketId });
    }

    // No hace falta tomar la conversación para validar: alcanza con que esté esperando a una persona (sin tomar,
    // "waiting_human") o que la tenga quien está validando ("isMine"); si la tiene otra persona, no se muestra.
    // Una conversación cerrada sin ticket también se puede identificar: así se registra lo que el cliente consultó.
    get canVerifyContact() {
        const c = this.selectedConversation;
        if (!c || !c.contact || c.contact.verified) {
            return false;
        }
        if (c.status === "closed") {
            return !c.helpdesk_ticket_id;
        }
        return c.status === "waiting_human" || this.isMine;
    }

    get verifyIsClosed() {
        const c = this.selectedConversation;
        return !!c && c.status === "closed";
    }

    // Sin empresa asignada: no se pudo asociar a ninguna. Con empresa: el cliente la dijo pero no se pudo validar.
    get verifyWithoutCompany() {
        const c = this.selectedConversation;
        return !!c && !!c.contact && !c.contact.company;
    }

    // Empresas que coinciden con lo escrito en el buscador (sin importar mayúsculas ni tildes).
    get verifyCompanyOptions() {
        const normalize = (text) =>
            (text || "")
                .toLowerCase()
                .normalize("NFD")
                .replace(/[\u0300-\u036f]/g, "");
        const query = normalize(this.state.verifyCompanyQuery.trim());
        const all = this.state.verifyCompanies;
        return query ? all.filter((company) => normalize(company.name).includes(query)) : all;
    }

    async openVerifyModal() {
        this.state.verifyOpen = true;
        this.state.verifyDone = "";
        this.state.verifyCompanyId = "";
        this.state.verifyCompanyQuery = "";
        const contact = this.selectedConversation && this.selectedConversation.contact;
        this.state.verifyNombre = (contact && contact.pending_partner_name) || "";
        this.state.verifyError = "";
        try {
            const result = await this.rpc("/ais_helpdesk_whatsapp/companies", {});
            this.state.verifyCompanies = result.companies || [];
            if (result.error) {
                this.state.verifyError = result.error;
            } else if (contact && contact.company) {
                // El cliente dijo de qué empresa era: se deja elegida si está en la lista.
                const said = this.state.verifyCompanies.find((company) => company.name === contact.company);
                this.state.verifyCompanyId = said ? String(said.id) : "";
            }
        } catch (error) {
            this.state.verifyCompanies = [];
            this.state.verifyError = error.message || "No se pudo cargar la lista de empresas.";
        }
    }

    closeVerifyModal() {
        this.state.verifyOpen = false;
        this.state.verifyDone = "";
    }

    async submitVerify() {
        const nombre = this.state.verifyNombre.trim();
        if (!this.state.verifyCompanyId) {
            this.state.verifyError = "Elegí la empresa de la lista.";
            return;
        }
        if (nombre.split(/\s+/).filter(Boolean).length < 2) {
            this.state.verifyError = "Escribí el nombre completo del cliente (nombre y apellido).";
            return;
        }
        const id = this.state.selectedId;
        this.state.actionPending = true;
        this.state.verifyError = "";
        try {
            const result = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/verify_contact`, {
                company_id: parseInt(this.state.verifyCompanyId, 10),
                nombre,
            });
            await this.loadConversations();
            if (this.state.selectedId) {
                await this.loadMessages();
            }
            if (result && result.closed) {
                // Cerrada: no vuelve a la IA. Se le avisa a la persona qué pasó con el ticket.
                this.state.verifyDone = result.ticket_created
                    ? "Cliente identificado. Se creó el ticket de esta conversación y quedó resuelto."
                    : "Cliente identificado. La conversación no tenía una consulta para registrar, así que no se creó ticket.";
            } else {
                this.state.verifyOpen = false;
            }
        } catch (error) {
            this.state.verifyError = error.message || "No se pudo validar el contacto.";
        } finally {
            this.state.actionPending = false;
        }
    }

    // Si la tenía tomada una persona, se le pregunta si resolvió ella la consulta: solo en ese caso el ticket queda a su nombre.
    returnToAi() {
        if (this.isMine) {
            this.state.returnAiOpen = true;
            return;
        }
        return this.confirmReturnToAi(false);
    }

    async confirmReturnToAi(resolved) {
        this.state.returnAiOpen = false;
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        return this.runAction("return_to_ai", { ticket_id: ticketId, resolved });
    }

    closeReturnAiModal() {
        this.state.returnAiOpen = false;
    }

    returnToWaiting() {
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        return this.runAction("return_to_waiting", { ticket_id: ticketId });
    }

    async openDelegate() {
        this.state.delegateOpen = true;
        this.state.delegateTo = "";
        this.state.actionError = "";
        try {
            this.state.team = await this.rpc("/ais_helpdesk_whatsapp/team", {});
        } catch (error) {
            this.state.actionError = error.message || "No se pudo leer el equipo.";
        }
    }

    closeDelegate() {
        this.state.delegateOpen = false;
    }

    async submitDelegate() {
        if (!this.state.delegateTo) {
            return;
        }
        await this.runAction("delegate", { to_user_id: Number(this.state.delegateTo) });
        if (!this.state.actionError) {
            this.state.delegateOpen = false;
        }
    }

    cancelDelegation() {
        return this.runAction("cancel_delegation");
    }

    acceptDelegation() {
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        return this.runAction("accept_delegation", { ticket_id: ticketId });
    }

    rejectDelegation() {
        return this.runAction("reject_delegation");
    }

    // Abre el chat de Odoo (Discuss) con el usuario, sin salir de esta pantalla.
    async openChatWith(userId) {
        const user = this.state.team.find((u) => u.id === Number(userId));
        if (!user) {
            return;
        }
        this.state.actionError = "";
        try {
            // El servicio de mensajería es del entorno global de Odoo 15, no del de este componente.
            const messaging = await Component.env.services.messaging.get();
            await messaging.openChat({ partnerId: user.partner_id });
        } catch (error) {
            this.state.actionError = `No se pudo abrir el chat de Odoo con ese usuario (${(error && error.message) || error}).`;
        }
    }

    async openChatWithDelegate() {
        const c = this.selectedConversation;
        if (!c || !c.delegated_to_user_id) {
            return;
        }
        if (!this.state.team.length) {
            try {
                this.state.team = await this.rpc("/ais_helpdesk_whatsapp/team", {});
            } catch (error) {
                this.state.actionError = error.message || "No se pudo leer el equipo.";
                return;
            }
        }
        return this.openChatWith(c.delegated_to_user_id);
    }

    // Acceso remoto: lista los equipos de la empresa del cliente y abre el escritorio del que se elija. La PC del
    // cliente le pide permiso antes de dejar entrar (lo exige MeshCentral, no este módulo).
    get canConnectRemote() {
        const c = this.selectedConversation;
        return Boolean(c && c.contact && c.contact.company);
    }

    async openRemoteModal() {
        const id = this.state.selectedId;
        if (!id) {
            return;
        }
        this.state.remoteOpen = true;
        this.state.remoteLoading = true;
        this.state.remoteError = "";
        this.state.remoteDevices = [];
        this.state.remoteSessions = [];
        try {
            const result = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/remote/devices`, {});
            this.state.remoteCompany = result.company || "";
            this.state.remoteDevices = result.devices || [];
            this.state.remoteSessions = result.sessions || [];
        } catch (error) {
            this.state.remoteError = (error.data && error.data.message) || error.message || "No se pudo consultar el acceso remoto.";
        } finally {
            this.state.remoteLoading = false;
        }
    }

    closeRemoteModal() {
        this.state.remoteOpen = false;
    }

    async connectRemote(device) {
        const id = this.state.selectedId;
        if (!id || !device.online || this.state.remoteConnecting) {
            return;
        }
        // La pestaña se abre ya, en el clic, para que el navegador no la bloquee al volver la respuesta.
        const tab = window.open("", "_blank");
        this.state.remoteConnecting = device.node_id;
        this.state.remoteError = "";
        try {
            const result = await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/remote/connect`, { node_id: device.node_id });
            if (tab) {
                tab.opener = null;
                tab.location.href = result.url;
            } else {
                window.location.assign(result.url);
            }
            this.state.remoteOpen = false;
        } catch (error) {
            if (tab) {
                tab.close();
            }
            this.state.remoteError = (error.data && error.data.message) || error.message || "No se pudo abrir la conexión.";
        } finally {
            this.state.remoteConnecting = "";
        }
    }

    formatSeconds(total) {
        const seconds = Math.max(0, Math.round(total || 0));
        const minutes = Math.floor(seconds / 60);
        return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
    }

    formatSessionDate(value) {
        return value ? new Date(value).toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }) : "";
    }

    openCloseModal() {
        this.state.closeOpen = true;
        this.state.closeResolution = "";
        this.state.closeError = "";
    }

    closeCloseModal() {
        this.state.closeOpen = false;
    }

    // keepTicket: cierra solo la conversación; el ticket queda como está (sin resolución) y se puede reabrir después.
    async submitClose(keepTicket = false) {
        const resolution = this.state.closeResolution.trim();
        if (!keepTicket && !resolution) {
            this.state.closeError = "Contá en pocas palabras cómo se resolvió, antes de cerrar.";
            return;
        }
        const id = this.state.selectedId;
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        this.state.actionPending = true;
        this.state.closeError = "";
        try {
            await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/close`, { resolution, ticket_id: ticketId, keep_ticket: keepTicket === true });
            this.state.closeOpen = false;
            await this.loadConversations();
            // El cierre resuelve el ticket: se vuelve a leer para que "Reabrir conversación" no quede ofrecido.
            if (ticketId) {
                await this.loadTicketInfo(ticketId);
            }
        } catch (error) {
            this.state.closeError = error.message || "No se pudo cerrar la conversación.";
        } finally {
            this.state.actionPending = false;
        }
    }

    backToList() {
        this.state.selectedId = null;
        this.notifier.setViewing(null);
    }

    openTicket() {
        const ticketId = this.selectedConversation && this.selectedConversation.helpdesk_ticket_id;
        if (!ticketId) {
            return;
        }
        this.action.doAction({
            type: "ir.actions.act_window",
            res_model: "helpdesk.ticket",
            res_id: ticketId,
            views: [[false, "form"]],
            target: "current",
        });
    }

    openStartModal(prefill) {
        this.state.startOpen = true;
        this.state.startPhone = (prefill && prefill.phone) || "";
        this.state.startName = (prefill && prefill.profile_name) || "";
        this.state.startTemplate = "";
        this.state.startParams = "";
        this.state.startTemplateName = "";
        this.state.startValues = [];
        this.state.startPartnerId = (prefill && prefill.partner_id) || null;
        this.state.startPartnerQuery = this.state.startPartnerId ? this.state.startName : "";
        this.state.startPartnerResults = [];
        this.state.startPartnerEmpty = false;
        this.state.startError = "";
        this.state.startTicketId = (prefill && prefill.ticket_id) || null;
        this.loadStartTemplates();
    }

    // Buscador de contactos de Odoo con celular: espera a que se deje de escribir y descarta respuestas viejas.
    onPartnerQueryInput(ev) {
        const query = ev.target.value;
        this.state.startPartnerQuery = query;
        this.state.startPartnerId = null;
        this.state.startPartnerEmpty = false;
        clearTimeout(this.partnerSearchTimer);
        if (query.trim().length < 2) {
            this.state.startPartnerResults = [];
            return;
        }
        this.partnerSearchTimer = setTimeout(async () => {
            const requestId = (this.partnerSearchSeq = (this.partnerSearchSeq || 0) + 1);
            try {
                const results = await this.rpc("/ais_helpdesk_whatsapp/partners/search", { query });
                if (requestId === this.partnerSearchSeq) {
                    this.state.startPartnerResults = results;
                    this.state.startPartnerEmpty = !results.length;
                }
            } catch (error) {
                this.state.startPartnerResults = [];
            }
        }, 300);
    }

    pickPartner(partner) {
        this.state.startPartnerId = partner.id;
        this.state.startPartnerQuery = partner.name;
        this.state.startPartnerResults = [];
        this.state.startPartnerEmpty = false;
        this.state.startPhone = partner.mobile;
        this.state.startName = partner.name;
        // Si ya hay una plantilla elegida, su primera variable (el nombre) se completa sola.
        if (this.state.startValues.length && !this.state.startValues[0]) {
            this.setStartValue(0, partner.name);
        }
    }

    // Si se cambia el número a mano, deja de ser el del contacto elegido.
    onStartPhoneInput() {
        this.state.startPartnerId = null;
    }

    async loadStartTemplates() {
        this.state.startTemplatesLoading = true;
        this.state.startTemplatesError = "";
        try {
            const result = await this.rpc("/ais_helpdesk_whatsapp/templates", {});
            this.state.startTemplates = result.templates || [];
            this.state.startTemplatesError = result.error || "";
        } catch (error) {
            this.state.startTemplates = [];
            this.state.startTemplatesError = error.message || "No se pudieron leer las plantillas.";
        } finally {
            this.state.startTemplatesLoading = false;
        }
    }

    // Sin lista de plantillas (Meta o el servicio no respondieron) se deja escribir el nombre a mano.
    get startManual() {
        return !this.state.startTemplatesLoading && !this.state.startTemplates.length;
    }

    get startTemplateSelected() {
        return this.state.startTemplates.find((t) => t.name === this.state.startTemplateName) || null;
    }

    get startPreview() {
        const template = this.startTemplateSelected;
        if (!template) {
            return "";
        }
        return template.body.replace(/\{\{(\d+)\}\}/g, (match, n) => {
            const value = (this.state.startValues[Number(n) - 1] || "").trim();
            return value || match;
        });
    }

    onStartTemplateChange(ev) {
        this.state.startTemplateName = ev.target.value;
        const template = this.startTemplateSelected;
        const values = new Array(template ? template.variables : 0).fill("");
        // La primera variable suele ser el nombre de quien recibe el mensaje.
        if (values.length && this.state.startName.trim()) {
            values[0] = this.state.startName.trim();
        }
        this.state.startValues = values;
    }

    setStartValue(index, value) {
        const values = [...this.state.startValues];
        values[index] = value;
        this.state.startValues = values;
    }

    closeStartModal() {
        this.state.startOpen = false;
    }

    async submitStart() {
        const phone = this.state.startPhone.trim();
        const manual = this.startManual;
        const templateName = (manual ? this.state.startTemplate : this.state.startTemplateName).trim();
        if (!phone || !templateName) {
            this.state.startError = manual ? "Faltan el número y la plantilla." : "Faltan el número y elegir la plantilla.";
            return;
        }
        let params;
        if (manual) {
            params = this.state.startParams
                .split(",")
                .map((p) => p.trim())
                .filter(Boolean);
        } else {
            params = this.state.startValues.map((v) => v.trim());
            if (params.some((v) => !v)) {
                this.state.startError = "Completá todas las variables de la plantilla.";
                return;
            }
        }
        this.state.startSending = true;
        this.state.startError = "";
        try {
            await this.rpc("/ais_helpdesk_whatsapp/conversations/start", {
                phone,
                template_name: templateName,
                profile_name: this.state.startName.trim() || null,
                helpdesk_partner_id: this.state.startPartnerId,
                params,
                ticket_id: this.state.startTicketId,
            });
            this.state.startOpen = false;
            await this.loadConversations();
        } catch (error) {
            this.state.startError = error.message || "No se pudo iniciar la conversación.";
        } finally {
            this.state.startSending = false;
        }
    }
}

WhatsappDashboard.template = "ais_helpdesk_whatsapp.WhatsappDashboard";

registry.category("actions").add("ais_whatsapp_dashboard", WhatsappDashboard);
