"""
Servicio auxiliar de IA para la excavadora IoT (práctica 5.3).

  POST /voice/interpret   audio (o texto de prueba) -> propuesta JSON validada. NO ejecuta movimientos.
  GET  /voice/health      disponibilidad de proveedores (sin claves).
  Swagger: /voice/docs

Está separado de las 21 APIs: no modifica sus contratos ni accede a RDS. Para autenticar y conocer el catálogo
real usa la propia API principal con el token de la sesión del usuario (GET /auth/me y GET /vehiculos/{id}/comandos).

Ejecutar:  uvicorn main:app --host 127.0.0.1 --port 8001   (detrás de Caddy; el puerto no se expone)
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import time
from collections import defaultdict, deque
from typing import Optional

import httpx
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

load_dotenv()

from providers import ProviderError, duracion_s, proveedores  # noqa: E402  (después de cargar .env)
from schemas import Propuesta, interpretar_json, validar  # noqa: E402

MAIN_API = os.getenv("MAIN_API_URL", "http://127.0.0.1:8000").rstrip("/")
MAX_BYTES = int(os.getenv("VOICE_MAX_BYTES", str(2 * 1024 * 1024)))          # 2 MB
MAX_SECONDS = float(os.getenv("VOICE_MAX_SECONDS", "8"))
IA_TIMEOUT_S = float(os.getenv("VOICE_IA_TIMEOUT_S", "20"))
RATE_PER_MIN = int(os.getenv("VOICE_RATE_PER_MIN", "10"))
RATE_PER_DAY = int(os.getenv("VOICE_RATE_PER_DAY", "300"))
MIMES = {"audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/aac", "audio/flac"}
ORIGINS = [o.strip() for o in os.getenv("CORS_ORIGINS", "https://margt002.github.io").split(",") if o.strip()]

app = FastAPI(title="Servicio auxiliar de voz · Excavadora IoT", version="1.0.0",
              docs_url="/voice/docs", openapi_url="/voice/openapi.json", redoc_url=None,
              description="Interpreta instrucciones de voz en español con IA (Groq o Gemini) y devuelve una "
                          "propuesta validada contra el catálogo real. No ejecuta movimientos.")
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["GET", "POST", "OPTIONS"],
                   allow_headers=["Authorization", "Content-Type"], allow_credentials=False, max_age=600)

PROVEEDORES = proveedores()


# ---------------------------------------------------------------------------- autenticación (vía API principal)
class Usuario(dict):
    pass


_cache_sesion: dict[str, tuple[float, dict]] = {}


async def usuario_actual(authorization: Optional[str] = Header(default=None)) -> Usuario:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(401, "Falta la sesión (Authorization: Bearer)")
    token = authorization[7:].strip()
    if not token or len(token) > 512:
        raise HTTPException(401, "Sesión inválida")
    clave = hashlib.sha256(token.encode()).hexdigest()
    ahora = time.monotonic()
    hit = _cache_sesion.get(clave)
    if hit and ahora - hit[0] < 60:
        return Usuario(hit[1], token=token)
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{MAIN_API}/auth/me", headers={"Authorization": f"Bearer {token}"})
    except httpx.HTTPError as e:
        raise HTTPException(503, "La API principal no responde para validar la sesión") from e
    if r.status_code == 401:
        _cache_sesion.pop(clave, None)
        raise HTTPException(401, "Sesión expirada o inválida")
    if r.status_code != 200:
        raise HTTPException(503, f"No se pudo validar la sesión (HTTP {r.status_code})")
    perfil = r.json()
    _cache_sesion[clave] = (ahora, perfil)
    return Usuario(perfil, token=token)


async def catalogo(usuario: Usuario, id_vehiculo: int) -> list[str]:
    """Catálogo real de la unidad, con los permisos del usuario (la API principal decide el acceso)."""
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{MAIN_API}/vehiculos/{id_vehiculo}/comandos",
                            headers={"Authorization": f"Bearer {usuario['token']}"})
    except httpx.HTTPError as e:
        raise HTTPException(503, "La API principal no responde (catálogo)") from e
    if r.status_code in (401, 403, 404):
        raise HTTPException(r.status_code, r.json().get("detail", "Sin acceso a esa unidad"))
    if r.status_code != 200:
        raise HTTPException(503, f"No se pudo leer el catálogo (HTTP {r.status_code})")
    nombres = [str(c.get("nombre", "")).upper() for c in r.json() if c.get("activo", 1)]
    return [n for n in nombres if n and n != "DETENER"] + (["DETENER"] if "DETENER" in nombres else [])


# ---------------------------------------------------------------------------- límite por usuario
_minuto: dict[str, deque] = defaultdict(deque)
_dia: dict[str, deque] = defaultdict(deque)


def limitar(usuario: Usuario) -> None:
    uid = str(usuario.get("id_usuario") or usuario.get("email") or "anon")
    ahora = time.monotonic()
    for cola, ventana, tope, txt in ((_minuto[uid], 60, RATE_PER_MIN, "por minuto"), (_dia[uid], 86400, RATE_PER_DAY, "por día")):
        while cola and ahora - cola[0] > ventana:
            cola.popleft()
        if len(cola) >= tope:
            raise HTTPException(429, f"Límite de {tope} interpretaciones {txt} para tu usuario")
    _minuto[uid].append(ahora)
    _dia[uid].append(ahora)


# ---------------------------------------------------------------------------- rutas
@app.get("/voice/health", summary="Disponibilidad del servicio y de los proveedores (sin claves)")
def health():
    return {
        "ok": True,
        "proveedores": {k: {"configurado": p.configurado, "modelo": p.modelo} for k, p in PROVEEDORES.items()},
        "limites": {"max_bytes": MAX_BYTES, "max_segundos": MAX_SECONDS, "por_minuto": RATE_PER_MIN},
    }


@app.post("/voice/interpret", response_model=Propuesta,
          summary="Interpretar una instrucción de voz (o texto de prueba)",
          description="Recibe audio (multipart, ≤ 2 MB, ≤ 8 s) o texto de prueba y devuelve una propuesta validada "
                      "contra el catálogo real de la unidad. La IA solo propone: este servicio NO envía movimientos.")
async def interpret(
    proveedor: str = Form(..., description="groq | gemini"),
    id_vehiculo: int = Form(..., gt=0),
    audio: Optional[UploadFile] = File(default=None, description="Grabación de MediaRecorder"),
    texto: Optional[str] = Form(default=None, max_length=300, description="Entrada de texto de prueba (sin micrófono)"),
    duracion_ms: Optional[int] = Form(default=None, ge=0, description="Duración informada por el navegador"),
    usuario: Usuario = Depends(usuario_actual),
):
    p = PROVEEDORES.get(proveedor)
    if not p:
        raise HTTPException(422, "Proveedor desconocido (usa groq o gemini)")
    if (audio is None) == (texto is None or not texto.strip()):
        raise HTTPException(422, "Envía audio o texto (solo uno)")
    limitar(usuario)
    permitidos = await catalogo(usuario, id_vehiculo)
    if not permitidos:
        raise HTTPException(409, "La unidad no tiene comandos en el catálogo")

    t0 = time.perf_counter()
    entrada = "texto" if audio is None else "audio"
    try:
        if audio is None:
            res = await asyncio.wait_for(asyncio.to_thread(p.interpretar_texto, texto.strip(), permitidos), IA_TIMEOUT_S)
        else:
            mime = (audio.content_type or "").split(";")[0].strip().lower()
            if mime not in MIMES:
                raise HTTPException(415, f"Formato de audio no permitido: {mime or 'desconocido'}")
            datos = await audio.read(MAX_BYTES + 1)
            if len(datos) > MAX_BYTES:
                raise HTTPException(413, "El audio supera 2 MB")
            if len(datos) < 1000:
                raise HTTPException(422, "Audio vacío o incompleto")
            if duracion_ms is not None and duracion_ms > MAX_SECONDS * 1000 + 500:
                raise HTTPException(413, f"El audio supera {MAX_SECONDS:g} s")
            real = await asyncio.to_thread(duracion_s, datos, mime)
            if real is not None and real > MAX_SECONDS + 0.5:
                raise HTTPException(413, f"El audio dura {real:.1f} s (máximo {MAX_SECONDS:g} s)")
            res = await asyncio.wait_for(asyncio.to_thread(p.interpretar_audio, datos, mime, permitidos), IA_TIMEOUT_S)
            del datos                                     # no se almacena el audio
    except asyncio.TimeoutError as e:
        raise HTTPException(504, f"{proveedor} no respondió en {IA_TIMEOUT_S:g} s") from e
    except ProviderError as e:
        raise HTTPException(e.status, e.mensaje) from e

    latencia = int((time.perf_counter() - t0) * 1000)
    try:
        propuesta = interpretar_json(res.texto_json)
    except ValueError as e:
        # JSON inválido = rechazo explícito (el navegador invalida y desarma)
        raise HTTPException(502, f"La IA devolvió un JSON inválido: {e}") from e
    trans = res.transcripcion if res.transcripcion is not None else propuesta.transcripcion
    ok, codigo, motivo, dur = validar(propuesta, set(permitidos), trans)
    return Propuesta(valido=ok, transcripcion=(trans or "")[:300], codigo=codigo, duracion_ms=dur, motivo=motivo,
                     proveedor=proveedor, modelo=res.modelo, entrada=entrada, latencia_ms=latencia)


@app.exception_handler(HTTPException)
async def http_error(_: Request, exc: HTTPException):
    return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
