from odoo import fields, models

from odoo.addons.ais_helpdesk_whatsapp.services import agent_client


class RemoteAccessWizard(models.TransientModel):
    """Equipos de una empresa para conectarse (acceso remoto) desde su ficha. Se llena al abrirse con lo que informa
    el servicio; no guarda nada en Odoo."""

    _name = "ais.remote.access.wizard"
    _description = "Conectar a un equipo del cliente"

    partner_id = fields.Many2one("res.partner", string="Empresa", readonly=True)
    device_ids = fields.One2many("ais.remote.access.device", "wizard_id", string="Equipos", readonly=True)

    def _load(self):
        self.ensure_one()
        result = agent_client.remote_devices(self.env, company_id=self.partner_id.id)
        self.device_ids = [
            (0, 0, {"name": d["name"], "os": d.get("os") or "", "online": bool(d.get("online")), "node_id": d["node_id"]})
            for d in result.get("devices", [])
        ]


class RemoteAccessDevice(models.TransientModel):
    _name = "ais.remote.access.device"
    _description = "Equipo del cliente (acceso remoto)"
    _order = "online desc, name"

    wizard_id = fields.Many2one("ais.remote.access.wizard", ondelete="cascade")
    name = fields.Char(string="Equipo")
    os = fields.Char(string="Sistema")
    online = fields.Boolean(string="Encendido")
    node_id = fields.Char()

    def action_connect(self):
        """Pide el enlace de un solo uso y abre el escritorio en otra pestaña. La PC del cliente pide permiso."""
        self.ensure_one()
        result = agent_client.remote_connect(self.env, node_id=self.node_id, company_id=self.wizard_id.partner_id.id)
        return {"type": "ir.actions.act_url", "url": result["url"], "target": "new"}
