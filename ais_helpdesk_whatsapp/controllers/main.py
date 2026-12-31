"""Rutas JSON para la pantalla OWL del panel. Proxy fino a services/agent_client: la lógica
y la autenticación contra el servicio viven ahí, esto solo expone esas funciones al navegador."""

import json
import logging

from odoo import http
from odoo.exceptions import AccessError, UserError
from odoo.http import request
from odoo.tools import html_escape

from odoo.addons.ais_helpdesk_whatsapp.services import agent_client

_GROUP = "helpdesk_mgmt.group_helpdesk_user"
_logger = logging.getLogger(__name__)


def _check_access():
    if not request.env.user.has_group(_GROUP):
        raise AccessError("No tenés acceso a la mesa de ayuda.")


def _config_param(key, default=""):
    return request.env["ir.config_parameter"].sudo().get_param(key) or default


def _is_requirement_ticket(ticket_id):
    """True si el ticket es de un nuevo requerimiento (categoría configurada): lo evalúa una persona, no la IA."""
    category_id = _config_param("ais_helpdesk_whatsapp.requirement_category_id")
    if not ticket_id or not category_id:
        return False
    ticket = request.env["helpdesk.ticket"].browse(int(ticket_id)).exists()
    return bool(ticket and ticket.category_id and str(ticket.category_id.id) == str(category_id))


def _reassign_ticket(ticket_id, user_id):
    # La conversación en el servicio ya se actualizó antes de llamar a esto: si tocar el ticket
    # falla (ej. el usuario asignado no tiene email y Odoo no puede notificarlo), no hay que
    # devolver error, la acción principal ya funcionó. Queda solo en el log para revisar.
    if not ticket_id or not user_id:
        return
    try:
        request.env["helpdesk.ticket"].browse(int(ticket_id)).user_id = int(user_id)
    except Exception:  # noqa: BLE001
        _logger.exception("No se pudo reasignar el ticket %s al usuario %s", ticket_id, user_id)


REMOTE_SESSIONS_SHOWN = 5  # sesiones anteriores que muestra la ventana Conectar


def _link_ticket_conversation(ticket_id, remote_id):
    """El ticket abre la conversación más reciente (un ticket puede tener varias a lo largo del tiempo)."""
    if not ticket_id:
        return
    try:
        request.env["helpdesk.ticket"].browse(int(ticket_id)).whatsapp_conversation_remote_id = remote_id
    except Exception:  # noqa: BLE001
        _logger.exception("No se pudo vincular el ticket %s a la conversación %s", ticket_id, remote_id)


def _unassign_ticket(ticket_id):
    if not ticket_id:
        return
    try:
        request.env["helpdesk.ticket"].browse(int(ticket_id)).user_id = False
    except Exception:  # noqa: BLE001
        _logger.exception("No se pudo dejar sin responsable el ticket %s", ticket_id)


def _is_admin():
    user = request.env.user
    return user.has_group("base.group_system") or user.has_group("helpdesk_mgmt.group_helpdesk_manager")


def _close_ticket_with_resolution(ticket_id, resolution):
    if not ticket_id:
        return
    try:
        ticket = request.env["helpdesk.ticket"].browse(int(ticket_id))
        if not ticket.exists():
            return
        stage = request.env["helpdesk.ticket.stage"].search([("name", "=", "Hecho")], limit=1)
        vals = {"stage_id": stage.id} if stage else {}
        if resolution:
            safe = html_escape(resolution).replace("\n", "<br/>")
            # ticket.description es un Markup: sumarle un string plano lo escapa (markupsafe lo
            # trata como texto no confiable). Se pasa a str primero para armar HTML real.
            vals["description"] = f"{str(ticket.description or '')}<p><b>Resolución:</b> {safe}</p>"
        if vals:
            ticket.write(vals)
    except Exception:  # noqa: BLE001
        _logger.exception("No se pudo cerrar el ticket %s con la resolución", ticket_id)


def _create_closed_ticket(remote_id, resolution):
    """Cierre con resolución de una conversación que no tiene ticket (el ticket ya no se crea al empezar
    el chat): se crea directamente en 'Hecho' para no perder el caso ni la resolución."""
    try:
        env = request.env
        conversation = env["ais.whatsapp.conversation"].search([("remote_id", "=", remote_id)], limit=1)
        messages = agent_client.get_messages(env, remote_id)
        customer_texts = [
            m["body"].strip() for m in messages if m.get("sender") == "customer" and (m.get("body") or "").strip()
        ]
        vals = {
            "name": (customer_texts[0] if customer_texts else "Consulta por WhatsApp")[:150],
            "description": "".join(
                [f"<p>{html_escape(text)}</p>" for text in customer_texts[:10]]
                + [f"<p><b>Resolución:</b> {html_escape(resolution)}</p>".replace("\n", "<br/>")]
            ),
            "whatsapp_conversation_remote_id": remote_id,
        }
        if conversation.company_name:
            partner = env["res.partner"].search(
                [("is_company", "=", True), ("name", "=", conversation.company_name)], limit=1
            )
            if partner:
                vals["partner_id"] = partner.id
        channel = env["helpdesk.ticket.channel"].search([("name", "=ilike", "Whatsapp")], limit=1)
        if channel:
            vals["channel_id"] = channel.id
        stage = env["helpdesk.ticket.stage"].search([("name", "=", "Hecho")], limit=1)
        if stage:
            vals["stage_id"] = stage.id
        env["helpdesk.ticket"].create(vals)
    except Exception:  # noqa: BLE001
        _logger.exception("No se pudo crear el ticket al cerrar la conversación %s", remote_id)


class WhatsappDashboardController(http.Controller):
    @http.route("/ais_helpdesk_whatsapp/config", type="json", auth="user")
    def config(self):
        _check_access()
        refresh_seconds = _config_param("ais_helpdesk_whatsapp.refresh_seconds", "4")
        usage = agent_client.get_usage(request.env) or {}
        return {
            "refresh_seconds": int(refresh_seconds) if refresh_seconds.isdigit() else 4,
            "agent_disabled": _config_param("ais_helpdesk_whatsapp.agent_disabled") == "True",
            "budget_exceeded": bool(usage.get("exceeded")),
            "budget_limit": usage.get("limit", 0),
            "budget_spent": usage.get("spent", 0),
            "user_id": request.env.user.id,
            "is_admin": _is_admin(),
        }

    @http.route("/ais_helpdesk_whatsapp/conversations", type="json", auth="user")
    def conversations(self, status=None, limit=200):
        _check_access()
        return agent_client.list_conversations(request.env, status=status, limit=limit)

    @http.route("/ais_helpdesk_whatsapp/messages/search", type="json", auth="user")
    def search_messages(self, q):
        _check_access()
        return agent_client.search_messages(request.env, q)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/messages", type="json", auth="user")
    def messages(self, remote_id):
        _check_access()
        return agent_client.get_messages(request.env, remote_id)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/history", type="json", auth="user")
    def history(self, remote_id, before=None, limit=3):
        """Conversaciones anteriores del mismo número, para verlas arriba de la actual (solo lectura)."""
        _check_access()
        return agent_client.get_history(request.env, remote_id, before=before, limit=limit)

    @http.route(
        "/ais_helpdesk_whatsapp/conversations/<int:remote_id>/messages/<int:message_id>/media",
        type="http",
        auth="user",
    )
    def message_media(self, remote_id, message_id):
        _check_access()
        content_type, content, disposition = agent_client.get_message_media(request.env, remote_id, message_id)
        headers = [("Content-Type", content_type)]
        if disposition:
            headers.append(("Content-Disposition", disposition))
        return request.make_response(content, headers=headers)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/reply", type="json", auth="user")
    def reply(self, remote_id, text, reply_to_message_id=None):
        _check_access()
        return agent_client.reply(request.env, remote_id, text, reply_to_message_id=reply_to_message_id)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/improve", type="json", auth="user")
    def improve(self, remote_id, text=""):
        _check_access()
        return agent_client.improve(request.env, remote_id, text)

    @http.route("/ais_helpdesk_whatsapp/status", type="json", auth="user")
    def status(self):
        """Problemas del servicio del agente (WhatsApp sin pago o con el token vencido, IA sin crédito...)."""
        _check_access()
        return {"problems": agent_client.get_status(request.env)}

    @http.route(
        "/ais_helpdesk_whatsapp/conversations/<int:remote_id>/reply_media",
        type="http",
        auth="user",
        methods=["POST"],
        csrf=True,
    )
    def reply_media(self, remote_id, caption="", **kwargs):
        """Imagen, video o documento desde el tablero (formulario con archivo, no JSON)."""
        _check_access()
        upload = request.httprequest.files.get("file")
        status, result = 200, {}
        if upload is None:
            status, result = 400, {"error": "Falta el archivo."}
        else:
            try:
                result = agent_client.reply_media(
                    request.env,
                    remote_id,
                    upload.filename or "archivo",
                    upload.read(),
                    upload.mimetype or "application/octet-stream",
                    caption=(caption or "").strip(),
                )
            except UserError as exc:
                status, result = 400, {"error": exc.args[0] if exc.args else str(exc)}
        response = request.make_response(json.dumps(result), headers=[("Content-Type", "application/json")])
        response.status_code = status
        return response

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/read", type="json", auth="user")
    def mark_read(self, remote_id):
        _check_access()
        return agent_client.mark_read(request.env, remote_id)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/take", type="json", auth="user")
    def take(self, remote_id, ticket_id=None):
        _check_access()
        result = agent_client.take(request.env, remote_id, taken_by=request.env.user.name)
        _reassign_ticket(ticket_id, request.env.user.id)
        return result

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/reopen", type="json", auth="user")
    def reopen(self, remote_id, ticket_id=None):
        _check_access()
        result = agent_client.reopen(request.env, remote_id)
        _reassign_ticket(ticket_id, request.env.user.id)
        _link_ticket_conversation(ticket_id, remote_id)
        return result

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/verify_contact", type="json", auth="user")
    def verify_contact(self, remote_id, company_id=None, nombre=""):
        _check_access()
        return agent_client.verify_contact(request.env, remote_id, company_id=company_id, nombre=nombre)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/remote/devices", type="json", auth="user")
    def remote_devices(self, remote_id):
        """Equipos de la empresa del cliente para conectarse (acceso remoto) y las sesiones ya hechas."""
        _check_access()
        result = agent_client.remote_devices(request.env, remote_id)
        sessions = agent_client.remote_sessions(request.env, remote_id)
        # Solo las 5 más recientes: la lista completa está en el informe de Sesiones remotas.
        result["sessions"] = sorted(sessions, key=lambda s: s.get("requested_at") or "", reverse=True)[:REMOTE_SESSIONS_SHOWN]
        return result

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/remote/connect", type="json", auth="user")
    def remote_connect(self, remote_id, node_id):
        _check_access()
        return agent_client.remote_connect(request.env, remote_id, node_id)

    @http.route("/ais_helpdesk_whatsapp/companies", type="json", auth="user")
    def companies(self):
        """Empresas de Odoo (las del servicio) para elegir a cuál pertenece quien escribe."""
        _check_access()
        companies, error = agent_client.get_companies(request.env)
        return {"companies": companies, "error": error}

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/return_to_ai", type="json", auth="user")
    def return_to_ai(self, remote_id, ticket_id=None, resolved=False):
        _check_access()
        result = agent_client.return_to_ai(request.env, remote_id, resolved=bool(resolved))
        # El ticket pasa a la IA para que siga atendiéndolo, salvo que la persona haya resuelto la consulta o sea un
        # nuevo requerimiento: ahí queda a nombre de la persona (si no, nadie se lo devolvía: HT00445).
        if not resolved and not _is_requirement_ticket(ticket_id):
            _reassign_ticket(ticket_id, _config_param("ais_helpdesk_whatsapp.ai_user_id"))
        return result

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/return_to_waiting", type="json", auth="user")
    def return_to_waiting(self, remote_id, ticket_id=None):
        _check_access()
        result = agent_client.return_to_waiting(request.env, remote_id)
        _unassign_ticket(ticket_id)
        return result

    @http.route("/ais_helpdesk_whatsapp/team", type="json", auth="user")
    def team(self):
        """Usuarios a los que se les puede delegar una conversación (los que tienen acceso a la mesa de ayuda)."""
        _check_access()
        group = request.env.ref(_GROUP)
        users = request.env["res.users"].search(
            [("groups_id", "in", group.id), ("id", "!=", request.env.user.id), ("share", "=", False)], order="name"
        )
        return [{"id": u.id, "name": u.name, "partner_id": u.partner_id.id} for u in users]

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/delegate", type="json", auth="user")
    def delegate(self, remote_id, to_user_id):
        _check_access()
        target = request.env["res.users"].browse(int(to_user_id)).exists()
        if not target or not target.has_group(_GROUP):
            raise AccessError("Ese usuario no tiene acceso a la mesa de ayuda.")
        result = agent_client.delegate(request.env, remote_id, target.id, target.name)
        contact = (result.get("conversation") or {}).get("contact") or {}
        try:
            target.partner_id.sudo().message_notify(
                partner_ids=[target.partner_id.id],
                subject="Te delegaron una conversación de WhatsApp",
                body=html_escape(
                    f"{request.env.user.name} te delegó la conversación con "
                    f"{contact.get('profile_name') or contact.get('wa_id') or 'un cliente'}. "
                    "Entrá a Mesa de Ayuda WhatsApp para aceptarla."
                ),
                author_id=request.env.user.partner_id.id,
            )
        except Exception:  # noqa: BLE001
            _logger.exception("No se pudo avisar al usuario %s de la delegación", target.id)
        return result

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/cancel_delegation", type="json", auth="user")
    def cancel_delegation(self, remote_id):
        _check_access()
        return agent_client.cancel_delegation(request.env, remote_id)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/accept_delegation", type="json", auth="user")
    def accept_delegation(self, remote_id, ticket_id=None):
        _check_access()
        result = agent_client.accept_delegation(request.env, remote_id)
        _reassign_ticket(ticket_id, request.env.user.id)
        return result

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/reject_delegation", type="json", auth="user")
    def reject_delegation(self, remote_id):
        _check_access()
        return agent_client.reject_delegation(request.env, remote_id)

    @http.route("/ais_helpdesk_whatsapp/conversations/<int:remote_id>/close", type="json", auth="user")
    def close(self, remote_id, resolution=None, ticket_id=None, keep_ticket=False):
        _check_access()
        result = agent_client.close(request.env, remote_id)
        if keep_ticket:
            return result
        if ticket_id:
            _close_ticket_with_resolution(ticket_id, resolution)
        elif resolution:
            _create_closed_ticket(remote_id, resolution)
        return result

    @http.route("/ais_helpdesk_whatsapp/tickets/<int:ticket_id>", type="json", auth="user")
    def ticket_info(self, ticket_id):
        _check_access()
        ticket = request.env["helpdesk.ticket"].browse(ticket_id)
        if not ticket.exists():
            return False
        return {
            "id": ticket.id,
            "number": ticket.number,
            "name": ticket.name,
            "stage": ticket.stage_id.name,
            "closed": bool(ticket.stage_id.closed),
        }

    @http.route("/ais_helpdesk_whatsapp/templates", type="json", auth="user")
    def templates(self):
        _check_access()
        templates, error = agent_client.get_templates(request.env)
        return {"templates": templates, "error": error}

    @http.route("/ais_helpdesk_whatsapp/partners/search", type="json", auth="user")
    def partners_search(self, query=""):
        """Contactos de Odoo con celular cargado (personas y empresas) para elegir a quién escribirle."""
        _check_access()
        query = (query or "").strip()
        if len(query) < 2:
            return []
        domain = [
            ("mobile", "!=", False),
            "|",
            "|",
            ("name", "ilike", query),
            ("parent_id.name", "ilike", query),
            ("mobile", "ilike", query),
        ]
        partners = request.env["res.partner"].search(domain, limit=8, order="name")
        return [
            {"id": p.id, "name": p.name, "company": p.parent_id.name or "", "mobile": p.mobile}
            for p in partners
        ]

    @http.route("/ais_helpdesk_whatsapp/conversations/start", type="json", auth="user")
    def start(self, phone, template_name, params=None, profile_name=None, helpdesk_partner_id=None, ticket_id=None):
        _check_access()
        result = agent_client.start_conversation(
            request.env,
            phone=phone,
            template_name=template_name,
            params=params,
            profile_name=profile_name,
            helpdesk_partner_id=helpdesk_partner_id,
            helpdesk_ticket_id=ticket_id,
        )
        if ticket_id:
            try:
                ticket = request.env["helpdesk.ticket"].browse(int(ticket_id))
                conversation = (result or {}).get("conversation") or {}
                if ticket.exists() and conversation.get("id"):
                    ticket.whatsapp_conversation_remote_id = conversation["id"]
            except Exception:  # noqa: BLE001
                _logger.exception("No se pudo vincular el ticket %s a la conversación nueva", ticket_id)
        return result
