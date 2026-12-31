from odoo import _, api, fields, models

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
            (0, 0, {"name": d["name"], "os": d.get("os") or "", "online": bool(d.get("online")), "node_id": d["node_id"], "note": d.get("note") or ""})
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
    note = fields.Char(string="Observaciones")

    def action_connect(self):
        """Pide el enlace de un solo uso y abre el escritorio en otra pestaña. La PC del cliente pide permiso."""
        self.ensure_one()
        result = agent_client.remote_connect(self.env, node_id=self.node_id, company_id=self.wizard_id.partner_id.id)
        return {"type": "ir.actions.act_url", "url": result["url"], "target": "new"}


class RemoteDeviceLine(models.TransientModel):
    """Lista de «Equipos remotos» (Configuración): todos los equipos de todas las empresas habilitadas. La observación se
    edita en la fila y se guarda en el servicio (campo «Descripción» del equipo en MeshCentral); Odoo no guarda nada."""

    _name = "ais.remote.device.line"
    _description = "Equipo remoto (lista de configuración)"
    _order = "company, name"

    company = fields.Char(string="Empresa", readonly=True)
    partner_id = fields.Many2one("res.partner", string="Empresa (ficha)", readonly=True)
    name = fields.Char(string="Equipo", readonly=True)
    os = fields.Char(string="Sistema", readonly=True)
    online = fields.Boolean(string="Encendido", readonly=True)
    node_id = fields.Char(readonly=True)
    note = fields.Char(string="Observaciones", size=200, help="Se ve en la ventana Conectar. Hasta 200 caracteres.")

    @api.model
    def action_open_all(self):
        """Menú Configuración → Equipos remotos: trae los equipos del servicio y abre la lista."""
        devices = agent_client.remote_inventory(self.env)
        partners = self.env["res.partner"].browse([d.get("company_id") or 0 for d in devices]).exists().ids
        lines = self.create(
            [
                {
                    "company": d.get("company") or "",
                    "partner_id": d.get("company_id") if d.get("company_id") in partners else False,
                    "name": d.get("name") or "",
                    "os": d.get("os") or "",
                    "online": bool(d.get("online")),
                    "node_id": d["node_id"],
                    "note": d.get("note") or "",
                }
                for d in devices
            ]
        )
        return {
            "type": "ir.actions.act_window",
            "name": _("Equipos remotos"),
            "res_model": self._name,
            "view_mode": "tree",
            "views": [(self.env.ref("ais_helpdesk_whatsapp.remote_device_line_view_tree").id, "tree")],
            "search_view_id": self.env.ref("ais_helpdesk_whatsapp.remote_device_line_view_search").id,
            "domain": [("id", "in", lines.ids)],
            "context": {"search_default_group_company": 1},
            "limit": 200,
            "target": "current",
        }

    def write(self, vals):
        if "note" in vals:
            # Se guarda primero en el servicio: si no lo acepta (sin acceso remoto habilitado, MeshCentral caído) se avisa.
            note = (vals["note"] or "").strip()
            for line in self:
                saved = agent_client.remote_set_note(self.env, line.node_id, note)
                vals = dict(vals, note=saved.get("note", note))
        return super().write(vals)
