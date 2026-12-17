/** @odoo-module **/

import { registry } from "@web/core/registry";
import { playSound, readSoundPreference, unlockAudio } from "./whatsapp_dashboard";

// Avisos de mensajes nuevos en las conversaciones que atiende el usuario (tomadas con su usuario), estén o no
// abierto el tablero: notificación del navegador, número sobre el ícono de la pestaña y «(n)» en el título.
const DEFAULT_POLL_MS = 4000;
const TITLE_PREFIX = /^\(\d+\)\s/;
const ACTION_TAG = "ais_whatsapp_dashboard";

class WhatsappNotifier {
    constructor(rpc, user, action) {
        this.rpc = rpc;
        this.userId = user.userId;
        this.action = action;
        this.shown = {}; // conversación → última notificación mostrada (se cierra al llegar otra)
        this.notified = {}; // conversación → último mensaje del cliente ya avisado (solo en memoria)
        this.viewing = null; // conversación abierta en el tablero
        this.unread = 0;
        this.faviconLink = null;
        this.faviconOriginal = null;
        this.baseTitle = null;
        this.stopped = false;
    }

    async start() {
        let intervalMs = DEFAULT_POLL_MS;
        try {
            const config = await this.rpc("/ais_helpdesk_whatsapp/config", {});
            if (config.refresh_seconds > 0) {
                intervalMs = config.refresh_seconds * 1000;
            }
            this.userId = config.user_id || this.userId;
        } catch (error) {
            return; // sin acceso a la mesa de ayuda: no hay nada que avisar
        }
        // El permiso de notificaciones solo se puede pedir con un clic del usuario.
        const ask = () => {
            document.removeEventListener("click", ask, true);
            if (window.Notification && Notification.permission === "default") {
                Notification.requestPermission();
            }
        };
        document.addEventListener("click", ask, true);
        // El audio también se habilita con el primer clic o tecla de la página (si no, el aviso no suena).
        const unlock = () => {
            if (unlockAudio()) {
                document.removeEventListener("click", unlock, true);
                document.removeEventListener("keydown", unlock, true);
            }
        };
        document.addEventListener("click", unlock, true);
        document.addEventListener("keydown", unlock, true);
        window.addEventListener("focus", () => this.refreshViewing());
        document.addEventListener("visibilitychange", () => this.refreshViewing());
        this.watchTitle();
        this.timer = setInterval(() => this.poll(), intervalMs);
        this.poll();
    }

    // Estado del permiso de notificaciones: granted, default, denied o unsupported.
    permission() {
        return window.Notification ? Notification.permission : "unsupported";
    }

    // Debe llamarse desde un clic del usuario: si no, el navegador no muestra el pedido.
    async requestPermission() {
        if (!window.Notification) {
            return "unsupported";
        }
        try {
            await Notification.requestPermission();
        } catch (error) {
            // Navegadores viejos usan callback: el estado se lee igual abajo.
        }
        return this.permission();
    }

    // El tablero avisa qué conversación tiene abierta (null al cerrarla).
    setViewing(id) {
        this.viewing = id;
        this.refreshViewing();
    }

    isLooking() {
        return document.visibilityState === "visible" && document.hasFocus();
    }

    // El servicio solo la da por leída si la tiene este usuario: con otra persona no cambia nada.
    async markRead(id) {
        try {
            await this.rpc(`/ais_helpdesk_whatsapp/conversations/${id}/read`, {});
        } catch (error) {
            // Sin conexión con el servicio: se reintenta en la próxima vuelta.
        }
    }

    refreshViewing() {
        if (this.viewing && this.isLooking()) {
            this.markRead(this.viewing);
        }
    }

    // Mensajes del cliente sin leer por quien tiene la conversación (para la lista del tablero).
    unreadCount(c) {
        if (c.taken_by_user_id === this.userId && this.viewing === c.id && this.isLooking()) {
            return 0;
        }
        return c.unread_count || 0;
    }

    async poll() {
        if (this.stopped) {
            return;
        }
        try {
            this.process(await this.rpc("/ais_helpdesk_whatsapp/conversations", {}));
        } catch (error) {
            // Sin conexión con el servicio: se reintenta en la próxima vuelta.
        }
    }

    // Avisos (globito y notificación): solo de las conversaciones que tiene este usuario.
    process(conversations) {
        const mine = conversations.filter((c) => c.taken_by_user_id === this.userId && c.unread_count > 0);
        const unread = mine.filter((c) => this.unreadCount(c) > 0);
        if (mine.length !== unread.length) {
            this.markRead(this.viewing); // la tiene abierta y le llegó algo
        }
        let isNew = false;
        for (const c of unread) {
            if (this.notified[c.id] !== c.last_customer_message_at) {
                this.notified[c.id] = c.last_customer_message_at;
                isNew = true;
                this.showNotification(c);
            }
        }
        if (isNew && readSoundPreference()) {
            playSound("message"); // un solo sonido por tanda; usa la misma campanita 🔔/🔕 del tablero
        }
        this.setCount(unread.length);
    }

    showNotification(c) {
        if (!window.Notification || Notification.permission !== "granted") {
            return;
        }
        const contact = c.contact || {};
        const name = contact.profile_name || contact.company || contact.wa_id || "Cliente";
        const title = contact.company && contact.profile_name ? `${contact.profile_name} (${contact.company})` : name;
        try {
            // Con el mismo «tag» el navegador reemplaza la anterior sin volver a avisar: cada mensaje lleva el suyo
            // y se cierra la notificación vieja de esa conversación para que no se acumulen.
            if (this.shown[c.id]) {
                this.shown[c.id].close();
            }
            const notification = new Notification(title, {
                body: (c.last_message_preview || "Mensaje nuevo").slice(0, 140),
                tag: `ais-whatsapp-${c.id}-${c.last_customer_message_at}`,
            });
            this.shown[c.id] = notification;
            notification.onclick = () => {
                window.focus();
                notification.close();
                this.action.doAction({
                    type: "ir.actions.client",
                    tag: ACTION_TAG,
                    name: "Conversaciones de WhatsApp",
                    params: { conversation_id: c.id },
                });
            };
        } catch (error) {
            // Algunos navegadores no permiten crear la notificación así: se sigue con el número.
        }
    }

    setCount(count) {
        if (count === this.unread) {
            return;
        }
        this.unread = count;
        this.applyTitle();
        this.drawFavicon();
    }

    watchTitle() {
        const el = document.querySelector("title");
        if (!el) {
            return;
        }
        // Odoo reescribe el título al cambiar de pantalla: se vuelve a poner el número.
        new MutationObserver(() => this.applyTitle()).observe(el, { childList: true, characterData: true, subtree: true });
    }

    applyTitle() {
        const clean = document.title.replace(TITLE_PREFIX, "");
        const wanted = this.unread > 0 ? `(${this.unread}) ${clean}` : clean;
        if (document.title !== wanted) {
            document.title = wanted;
        }
    }

    drawFavicon() {
        const link = this.faviconLink || document.querySelector('link[rel~="icon"]');
        if (!link) {
            return;
        }
        if (!this.faviconLink) {
            this.faviconLink = link;
            this.faviconOriginal = link.href;
        }
        if (!this.unread) {
            link.href = this.faviconOriginal;
            return;
        }
        const count = this.unread;
        const image = new Image();
        image.onload = () => {
            if (count !== this.unread) {
                return; // cambió mientras cargaba el ícono
            }
            // En una pestaña el ícono mide 16 px: el globito ocupa casi todo para que el número se lea.
            const size = 64;
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = size;
            const ctx = canvas.getContext("2d");
            ctx.drawImage(image, 0, 0, size, size);
            ctx.beginPath();
            ctx.arc(size / 2, size / 2, size / 2 - 1, 0, 2 * Math.PI);
            ctx.fillStyle = "#D93025";
            ctx.fill();
            ctx.lineWidth = 4;
            ctx.strokeStyle = "#FFFFFF";
            ctx.stroke();
            ctx.fillStyle = "#FFFFFF";
            ctx.font = `bold ${count > 9 ? 34 : 44}px sans-serif`;
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(count > 9 ? "9+" : String(count), size / 2, size / 2 + 3);
            link.href = canvas.toDataURL("image/png");
        };
        image.src = this.faviconOriginal;
    }
}

export const whatsappNotifierService = {
    dependencies: ["rpc", "user", "action"],
    start(env, { rpc, user, action }) {
        const notifier = new WhatsappNotifier(rpc, user, action);
        notifier.start();
        return notifier;
    },
};

registry.category("services").add("ais_whatsapp_notifier", whatsappNotifierService);
