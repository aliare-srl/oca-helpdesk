"""Cliente HTTP contra la API del servicio AgenteIA-MesadeAyuda-Odoo (el "panel").

El servicio es el dueño de las conversaciones: este módulo solo muestra lo que la API
le entrega y dispara las acciones a través de ella. No hay nada de esto en el XML-RPC
del Helpdesk: es una API HTTP aparte, protegida por una clave compartida (X-Panel-Key).
"""

import logging

import requests

from odoo import _
from odoo.exceptions import UserError

_logger = logging.getLogger(__name__)

TIMEOUT = 10


def _config(env):
    params = env["ir.config_parameter"].sudo()
    base_url = (params.get_param("ais_helpdesk_whatsapp.service_url") or "").rstrip("/")
    api_key = params.get_param("ais_helpdesk_whatsapp.panel_api_key") or ""
    if not base_url or not api_key:
        raise UserError(
            _("Falta configurar la URL del servicio o la clave de la API en Ajustes > Mesa de Ayuda WhatsApp.")
        )
    return base_url, api_key


def _request(env, method, path, json_body=None, params=None, timeout=TIMEOUT, data=None, files=None):
    base_url, api_key = _config(env)
    url = f"{base_url}{path}"
    try:
        response = requests.request(
            method,
            url,
            json=json_body,
            params=params,
            data=data,
            files=files,
            headers={"X-Panel-Key": api_key},
            timeout=timeout,
        )
    except requests.RequestException as exc:
        _logger.warning("Error llamando a %s: %s", url, exc)
        raise UserError(_("No se pudo conectar con el servicio de WhatsApp: %s") % exc) from exc

    if response.status_code == 401:
        raise UserError(_("La clave de la API configurada es inválida."))
    if response.status_code == 404 and not path.startswith("/api/remote"):
        raise UserError(_("No se encontró la conversación en el servicio."))
    if response.status_code == 403 and not path.startswith("/api/remote"):
        try:
            detail = response.json().get("error")
        except ValueError:
            detail = None
        raise UserError(detail or _("No tenés permiso para hacer esto con la conversación."))
    if path.startswith("/api/remote") and response.status_code >= 400:
        # El acceso remoto responde con el motivo en `error` (equipo apagado, empresa sin equipos, etc.).
        try:
            detail = response.json().get("error")
        except ValueError:
            detail = None
        raise UserError(detail or _("El acceso remoto devolvió un error (%s).") % response.status_code)
    if response.status_code >= 400:
        raise UserError(
            _("El servicio de WhatsApp devolvió un error (%(code)s): %(detail)s")
            % {"code": response.status_code, "detail": response.text[:300]}
        )
    return response.json() if response.content else {}


def list_conversations(env, status=None, limit=200):
    params = {"limit": limit}
    if status:
        params["status"] = status
    return _request(env, "GET", "/api/conversations", params=params).get("conversations", [])


def get_status(env):
    """Problemas detectados por el servicio en WhatsApp o en la IA (lista vacía si está todo bien). Es solo un
    aviso: si el servicio no responde no debe romper el tablero."""
    try:
        return _request(env, "GET", "/api/status", timeout=3).get("problems", [])
    except Exception:  # noqa: BLE001
        return []


def get_usage(env):
    """{limit, spent, exceeded} del gasto de IA del mes (USD), o None si el servicio no responde: el
    tope es solo informativo acá, no debe romper Ajustes ni el tablero."""
    try:
        return _request(env, "GET", "/api/usage", timeout=3)
    except UserError:
        return None


def get_templates(env):
    """(plantillas aprobadas, error): las que sirven para escribirle a un cliente. Si el servicio o Meta no
    responden devuelve una lista vacía y el motivo, para que el tablero deje escribir el nombre a mano."""
    try:
        return _request(env, "GET", "/api/templates", timeout=10).get("templates", []), None
    except UserError as exc:
        return [], str(exc.args[0]) if exc.args else str(exc)


def search_messages(env, query):
    """Conversaciones (de cualquier estado) con mensajes que contienen el texto."""
    return _request(env, "GET", "/api/messages/search", params={"q": query}).get("results", [])


def get_messages(env, remote_id):
    return _request(env, "GET", f"/api/conversations/{remote_id}/messages").get("messages", [])


def get_history(env, remote_id, before=None, limit=3):
    """Conversaciones anteriores del mismo número (con sus mensajes), de a tandas: {total, has_more, conversations}.
    Con `before` (id de la más vieja ya cargada) sigue desde ahí; con limit=0 solo cuenta."""
    params = {"limit": limit}
    if before:
        params["before"] = before
    return _request(env, "GET", f"/api/conversations/{remote_id}/history", params=params)


def get_message_media(env, remote_id, message_id):
    """Devuelve (content_type, contenido, Content-Disposition) del adjunto real de un mensaje. No usa _request: esa
    función siempre espera JSON, y esto es el archivo en bruto (ej. la imagen del cliente)."""
    base_url, api_key = _config(env)
    url = f"{base_url}/api/conversations/{remote_id}/messages/{message_id}/media"
    try:
        response = requests.get(url, headers={"X-Panel-Key": api_key}, timeout=MEDIA_TIMEOUT)
    except requests.RequestException as exc:
        _logger.warning("Error llamando a %s: %s", url, exc)
        raise UserError(_("No se pudo conectar con el servicio de WhatsApp: %s") % exc) from exc
    if response.status_code != 200:
        raise UserError(_("No se encontró el adjunto en el servicio."))
    return (
        response.headers.get("Content-Type", "application/octet-stream"),
        response.content,
        response.headers.get("Content-Disposition", ""),
    )


def _actor(env):
    """Quién hace la acción: el servicio solo deja actuar sobre una conversación tomada a quien la tomó
    (un administrador puede soltarla)."""
    user = env.user
    return {
        "user_id": user.id,
        "user_name": user.name,
        "is_admin": user.has_group("base.group_system") or user.has_group("helpdesk_mgmt.group_helpdesk_manager"),
    }


def _action(env, remote_id, name, **extra):
    return _request(env, "POST", f"/api/conversations/{remote_id}/{name}", json_body={**_actor(env), **extra})


def mark_read(env, remote_id):
    """El usuario está viendo la conversación: el servicio la da por leída solo si es quien la tiene."""
    return _action(env, remote_id, "read")


def reply(env, remote_id, text, reply_to_message_id=None):
    """Respuesta de texto. Con `reply_to_message_id` (el id de un mensaje de la conversación) sale citándolo."""
    extra = {"reply_to_message_id": reply_to_message_id} if reply_to_message_id else {}
    return _action(env, remote_id, "reply", text=text, **extra)


MEDIA_TIMEOUT = 120


def reply_media(env, remote_id, filename, content, mime_type, caption=""):
    """Manda una imagen, un video o un documento (con pie opcional). Va como formulario con el archivo, no JSON."""
    actor = _actor(env)
    form = {"user_id": actor["user_id"], "user_name": actor["user_name"], "caption": caption}
    if actor["is_admin"]:
        form["is_admin"] = "1"  # el servicio toma cualquier texto no vacío como verdadero: no mandar "False"
    return _request(
        env,
        "POST",
        f"/api/conversations/{remote_id}/reply_media",
        data=form,
        files={"file": (filename, content, mime_type)},
        timeout=MEDIA_TIMEOUT,
    )


def take(env, remote_id, taken_by=None):
    return _action(env, remote_id, "take", taken_by=taken_by)


def reopen(env, remote_id):
    """Reabre una conversación cerrada cuyo ticket sigue sin resolver: queda tomada por quien la reabre."""
    return _action(env, remote_id, "reopen")


def improve(env, remote_id, text):
    """Reescribe con mejores expresiones el borrador de quien atiende, sin perder el hilo de la conversación.
    No manda nada al cliente: devuelve {"text": ...} para que la persona lo revise y lo envíe."""
    return _action(env, remote_id, "improve", text=text)


def verify_contact(env, remote_id, company_id=None, nombre=""):
    """Una persona identifica a quien escribe eligiendo su empresa de la lista y escribiendo su nombre completo: el
    servicio da de alta el contacto en esa empresa y lo valida. Una conversación abierta vuelve a la IA; una cerrada
    sigue cerrada y, si tiene contenido, se crea su ticket ya resuelto (responde `closed` y `ticket_created`)."""
    return _action(env, remote_id, "verify_contact", company_id=company_id, nombre=nombre)


def get_companies(env):
    """(empresas, error): las empresas de Odoo para elegir a cuál pertenece quien escribe. Si el servicio no
    responde devuelve una lista vacía y el motivo."""
    try:
        return _request(env, "GET", "/api/companies", timeout=15).get("companies", []), None
    except UserError as exc:
        return [], str(exc.args[0]) if exc.args else str(exc)


def return_to_ai(env, remote_id, resolved=False):
    """resolved=True: quien la tenía tomada resolvió la consulta, y el ticket queda a su nombre aunque después lo cierre la IA."""
    return _action(env, remote_id, "return_to_ai", resolved=resolved)


def return_to_waiting(env, remote_id):
    return _action(env, remote_id, "return_to_waiting")


def delegate(env, remote_id, to_user_id, to_user_name):
    return _action(env, remote_id, "delegate", to_user_id=to_user_id, to_user_name=to_user_name)


def cancel_delegation(env, remote_id):
    return _action(env, remote_id, "cancel_delegation")


def accept_delegation(env, remote_id):
    return _action(env, remote_id, "accept_delegation")


def reject_delegation(env, remote_id):
    return _action(env, remote_id, "reject_delegation")


def close(env, remote_id):
    return _action(env, remote_id, "close")


def start_conversation(
    env, phone, template_name, params=None, profile_name=None, helpdesk_partner_id=None, helpdesk_ticket_id=None
):
    body = {"phone": phone, "template_name": template_name, "params": params or []}
    if profile_name:
        body["profile_name"] = profile_name
    if helpdesk_partner_id:
        body["helpdesk_partner_id"] = helpdesk_partner_id
    if helpdesk_ticket_id:
        body["helpdesk_ticket_id"] = helpdesk_ticket_id
    return _request(env, "POST", "/api/conversations/start", json_body=body)


# --- Acceso remoto (servicio v1.42.0 o posterior; por empresa e informe general, v1.44.0) ---
def remote_devices(env, remote_id=None, company_id=None):
    """Equipos de la empresa de la conversación (o de la empresa `company_id` de Odoo, desde su ficha):
    {"company", "devices": [{node_id, name, online, os, note}]}."""
    params = {"conversation_id": remote_id} if remote_id else {"company_id": company_id}
    return _request(env, "GET", "/api/remote/devices", params=params)


def remote_inventory(env):
    """Equipos de todas las empresas habilitadas, con su observación: [{company, company_id, node_id, name, online, os, note}]."""
    return _request(env, "GET", "/api/remote/inventory").get("devices", [])


def remote_set_note(env, node_id, note):
    """Guarda la observación de un equipo (solo operadores habilitados); devuelve el equipo ya guardado."""
    return _request(env, "POST", "/api/remote/devices/note", json_body={**_actor(env), "node_id": node_id, "note": note}).get("device", {})


def remote_connect(env, remote_id=None, node_id=None, company_id=None):
    """Pide el enlace de un solo uso que abre el escritorio del equipo: {"url", "session"}."""
    body = {**_actor(env), "node_id": node_id}
    if remote_id:
        body["conversation_id"] = remote_id
    else:
        body["company_id"] = company_id
    return _request(env, "POST", "/api/remote/connect", json_body=body)


def remote_sessions(env, remote_id):
    """Sesiones ya hechas desde esa conversación (persona, equipo, tiempo conectado y activo)."""
    return _request(env, "GET", "/api/remote/sessions", params={"conversation_id": remote_id}).get("sessions", [])


def remote_sessions_report(env, company_id=None, operator_id=None, date_from=None, date_to=None, limit=1000):
    """Informe de sesiones (todas las que cumplan los filtros), de la más nueva a la más vieja."""
    params = {"limit": limit}
    for key, value in (("company_id", company_id), ("operator_id", operator_id), ("date_from", date_from), ("date_to", date_to)):
        if value:
            params[key] = value
    return _request(env, "GET", "/api/remote/sessions", params=params).get("sessions", [])
