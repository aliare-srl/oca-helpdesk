from datetime import date
from unittest import mock

from odoo.tests import TransactionCase, tagged

AGENT = "odoo.addons.ais_helpdesk_whatsapp.services.agent_client"

SESSION = {
    "id": 1,
    "operator": "Ana",
    "operator_id": 7,
    "device": "CAJA-1",
    "requested_at": "2026-12-29T16:31:05.123456+00:00",
    "ended_at": "2026-12-29T16:33:00+00:00",
    "connected_seconds": 3725,
    "active_seconds": 35,
    "actions": 179,
    "mouse": 167,
    "keyboard": 12,
    "conversation_id": 315,
    "contact": "Laura",
    "ticket_id": 0,
    "company": "CNQ Viandas",
    "company_id": 0,
}


@tagged("post_install", "-at_install")
class TestRemoteAccess(TransactionCase):
    def setUp(self):
        super().setUp()
        self.company = self.env["res.partner"].create({"name": "CNQ Viandas", "is_company": True})
        self.contact = self.env["res.partner"].create({"name": "Laura", "parent_id": self.company.id})
        self.session = dict(SESSION, company_id=self.company.id)

    # --- Conectar desde la ficha ---
    def test_conectar_lista_los_equipos_de_la_empresa(self):
        devices = {"company": "CNQ Viandas", "devices": [
            {"node_id": "node//A", "name": "CAJA-1", "online": True, "os": "Windows 11"},
            {"node_id": "node//B", "name": "OFICINA", "online": False, "os": "Windows 10"},
        ]}
        with mock.patch(f"{AGENT}.remote_devices", return_value=devices) as listing:
            action = self.company.action_remote_connect()
        listing.assert_called_once()
        self.assertEqual(listing.call_args.kwargs, {"company_id": self.company.id})
        wizard = self.env["ais.remote.access.wizard"].browse(action["res_id"])
        self.assertEqual(wizard.device_ids.mapped("name"), ["CAJA-1", "OFICINA"])
        self.assertEqual(wizard.device_ids.filtered("online").name, "CAJA-1")

    def test_desde_un_contacto_usa_la_empresa(self):
        with mock.patch(f"{AGENT}.remote_devices", return_value={"devices": []}) as listing:
            action = self.contact.action_remote_connect()
        self.assertEqual(listing.call_args.kwargs, {"company_id": self.company.id})
        self.assertEqual(self.env["ais.remote.access.wizard"].browse(action["res_id"]).partner_id, self.company)

    def test_conectar_pide_el_enlace_y_lo_abre_en_otra_pestana(self):
        wizard = self.env["ais.remote.access.wizard"].create({"partner_id": self.company.id})
        device = self.env["ais.remote.access.device"].create({"wizard_id": wizard.id, "name": "CAJA-1", "online": True, "node_id": "node//A"})
        with mock.patch(f"{AGENT}.remote_connect", return_value={"url": "https://acceso.example.com/x"}) as connect:
            action = device.action_connect()
        self.assertEqual(connect.call_args.kwargs, {"node_id": "node//A", "company_id": self.company.id})
        self.assertEqual((action["type"], action["url"], action["target"]), ("ir.actions.act_url", "https://acceso.example.com/x", "new"))

    # --- Informe ---
    def test_informe_de_la_empresa_trae_todos_los_datos(self):
        with mock.patch(f"{AGENT}.remote_sessions_report", return_value=[self.session]) as report:
            action = self.contact.action_remote_sessions()
        self.assertEqual(report.call_args.kwargs, {"company_id": self.company.id})
        line = self.env["ais.remote.session.line"].search(action["domain"])
        self.assertEqual(len(line), 1)
        self.assertEqual((line.partner_id, line.operator, line.device, line.contact), (self.company, "Ana", "CAJA-1", "Laura"))
        self.assertEqual((line.connected_display, line.active_display), ("1 h 2 min 5 s", "35 s"))
        self.assertEqual((line.actions, line.mouse, line.keyboard, line.conversation_id), (179, 167, 12, 315))
        self.assertEqual(str(line.requested_at), "2026-12-29 16:31:05")
        self.assertEqual(str(line.ended_at), "2026-12-29 16:33:00")

    def test_ticket_inexistente_no_rompe_y_el_existente_se_enlaza(self):
        team = self.env["helpdesk.ticket.team"].search([], limit=1)
        ticket = self.env["helpdesk.ticket"].create({"name": "Prueba", "description": "x", "team_id": team.id} if team else {"name": "Prueba", "description": "x"})
        sessions = [dict(self.session, ticket_id=ticket.id), dict(self.session, id=2, ticket_id=999999999)]
        with mock.patch(f"{AGENT}.remote_sessions_report", return_value=sessions):
            lines = self.env["ais.remote.session.line"].search(self.company.action_remote_sessions()["domain"])
        self.assertEqual(sorted(lines.mapped(lambda l: l.ticket_id.id or 0)), [0, ticket.id])

    def test_sesion_sin_conversacion_ni_fin(self):
        data = dict(self.session, conversation_id=None, contact=None, ended_at=None)
        with mock.patch(f"{AGENT}.remote_sessions_report", return_value=[data]):
            line = self.env["ais.remote.session.line"].search(self.company.action_remote_sessions()["domain"])
        self.assertEqual((line.conversation_id, line.contact, line.ended_at), (0, "", False))

    def test_abrir_conversacion_va_al_tablero(self):
        line = self.env["ais.remote.session.line"].create({"conversation_id": 315})
        action = line.action_open_conversation()
        self.assertEqual((action["type"], action["tag"], action["params"]), ("ir.actions.client", "ais_whatsapp_dashboard", {"conversation_id": 315}))

    def test_el_informe_general_abre_directo_con_todas_las_sesiones(self):
        other = dict(self.session, id=2, company="Otra", company_id=0, device="OFICINA")
        with mock.patch(f"{AGENT}.remote_sessions_report", return_value=[self.session, other]) as report:
            action = self.env["ais.remote.session.line"].action_open_all()
        self.assertEqual(report.call_args.kwargs, {})
        self.assertEqual((action["type"], action["res_model"], action["view_mode"]), ("ir.actions.act_window", "ais.remote.session.line", "tree"))
        self.assertEqual(self.env["ais.remote.session.line"].search_count(action["domain"]), 2)

    def test_la_fecha_es_la_del_dia_en_argentina(self):
        data = dict(self.session, requested_at="2026-12-30T01:30:00+00:00")  # 22:30 del 29 en Argentina
        with mock.patch(f"{AGENT}.remote_sessions_report", return_value=[data]):
            line = self.env["ais.remote.session.line"].search(self.company.action_remote_sessions()["domain"])
        self.assertEqual(str(line.session_date), "2026-12-29")
