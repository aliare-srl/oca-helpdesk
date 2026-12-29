from datetime import datetime, timezone

from odoo import _, fields, models

from odoo.addons.ais_helpdesk_whatsapp.services import agent_client


def _to_naive_utc(value):
    """Fecha ISO del servicio (con zona) -> datetime sin zona en UTC, como las guarda Odoo."""
    if not value:
        return False
    parsed = datetime.fromisoformat(value).replace(microsecond=0)
    if parsed.tzinfo:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed


def _duration(seconds):
    seconds = max(0, int(seconds or 0))
    minutes, rest = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    if hours:
        return f"{hours} h {minutes} min {rest} s"
    return f"{minutes} min {rest} s" if minutes else f"{rest} s"


class RemoteSessionLine(models.TransientModel):
    """Una sesión de acceso remoto del informe. Se llena con lo que informa el servicio (que es quien las registra);
    Odoo no guarda nada: son registros temporales para mostrar, ordenar y exportar el informe."""

    _name = "ais.remote.session.line"
    _description = "Sesión de acceso remoto (informe)"
    _order = "requested_at desc, id desc"

    requested_at = fields.Datetime(string="Inicio (pedido)")
    ended_at = fields.Datetime(string="Fin")
    partner_id = fields.Many2one("res.partner", string="Empresa")
    company = fields.Char(string="Empresa (nombre)")
    operator = fields.Char(string="Operador")
    device = fields.Char(string="Equipo")
    connected_seconds = fields.Integer(string="Conectado (s)")
    active_seconds = fields.Integer(string="Activo (s)")
    connected_display = fields.Char(string="Tiempo conectado")
    active_display = fields.Char(string="Tiempo activo")
    actions = fields.Integer(string="Acciones")
    mouse = fields.Integer(string="Mouse")
    keyboard = fields.Integer(string="Teclado")
    conversation_id = fields.Integer(string="Conversación #")
    contact = fields.Char(string="Contacto")
    ticket_id = fields.Many2one("helpdesk.ticket", string="Ticket")

    def action_open_conversation(self):
        """Abre la conversación desde la que se pidió la sesión, en el tablero de Conversaciones."""
        self.ensure_one()
        return {
            "type": "ir.actions.client",
            "tag": "ais_whatsapp_dashboard",
            "params": {"conversation_id": self.conversation_id},
        }

    def _values_from_service(self, data):
        ticket = self.env["helpdesk.ticket"].browse(data.get("ticket_id") or 0).exists()
        partner = self.env["res.partner"].browse(data.get("company_id") or 0).exists()
        return {
            "requested_at": _to_naive_utc(data.get("requested_at")),
            "ended_at": _to_naive_utc(data.get("ended_at")),
            "partner_id": partner.id or False,
            "company": data.get("company") or "",
            "operator": data.get("operator") or "",
            "device": data.get("device") or "",
            "connected_seconds": data.get("connected_seconds") or 0,
            "active_seconds": data.get("active_seconds") or 0,
            "connected_display": _duration(data.get("connected_seconds")),
            "active_display": _duration(data.get("active_seconds")),
            "actions": data.get("actions") or 0,
            "mouse": data.get("mouse") or 0,
            "keyboard": data.get("keyboard") or 0,
            "conversation_id": data.get("conversation_id") or 0,
            "contact": data.get("contact") or "",
            "ticket_id": ticket.id or False,
        }

    def _open_report(self, name, **filters):
        """Trae las sesiones del servicio y abre la lista del informe (se puede ordenar, filtrar y exportar)."""
        sessions = agent_client.remote_sessions_report(self.env, **filters)
        lines = self.create([self._values_from_service(s) for s in sessions])
        return {
            "type": "ir.actions.act_window",
            "name": name,
            "res_model": self._name,
            "view_mode": "tree",
            "views": [(self.env.ref("ais_helpdesk_whatsapp.remote_session_line_view_tree").id, "tree")],
            "search_view_id": self.env.ref("ais_helpdesk_whatsapp.remote_session_line_view_search").id,
            "domain": [("id", "in", lines.ids)],
            "target": "current",
        }


class RemoteSessionReportWizard(models.TransientModel):
    """Filtros del informe general de sesiones de acceso remoto."""

    _name = "ais.remote.session.report.wizard"
    _description = "Informe de sesiones de acceso remoto"

    date_from = fields.Date(string="Desde")
    date_to = fields.Date(string="Hasta")
    partner_id = fields.Many2one("res.partner", string="Empresa", domain=[("is_company", "=", True)])
    user_id = fields.Many2one("res.users", string="Operador")

    def action_open(self):
        self.ensure_one()
        return self.env["ais.remote.session.line"]._open_report(
            _("Sesiones de acceso remoto"),
            company_id=self.partner_id.id or None,
            operator_id=self.user_id.id or None,
            date_from=self.date_from.isoformat() if self.date_from else None,
            date_to=self.date_to.isoformat() if self.date_to else None,
        )
