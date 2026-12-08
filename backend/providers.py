"""
Adaptadores de proveedor de IA (intercambiables). Todos implementan la misma interfaz:

    interpretar_audio(audio: bytes, mime: str, permitidos: list[str]) -> Resultado
    interpretar_texto(texto: str, permitidos: list[str]) -> Resultado

  - GroqProvider:   Whisper (transcripción en español) + modelo de chat con salida JSON.
  - GeminiProvider: el modelo escucha el audio directamente y devuelve JSON (un solo paso).

Las claves se leen SOLO del entorno del servidor (.env). Ningún proveedor ejecuta nada: devuelven texto JSON
que después valida schemas.py. Los errores se traducen a ProviderError con un código HTTP para el navegador.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from typing import Optional

from schemas import instruccion


class ProviderError(Exception):
    def __init__(self, status: int, mensaje: str):
        super().__init__(mensaje)
        self.status = status
        self.mensaje = mensaje


@dataclass
class Resultado:
    texto_json: str                 # salida cruda del modelo (JSON en texto)
    transcripcion: Optional[str]    # transcripción real (Whisper o texto escrito); None si el modelo transcribe
    modelo: str


EXT = {"audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "audio/wav": "wav",
       "audio/x-wav": "wav", "audio/aac": "aac", "audio/flac": "flac"}
GEMINI_MIME = {"audio/wav", "audio/x-wav", "audio/mpeg", "audio/aac", "audio/ogg", "audio/flac", "audio/aiff"}


def a_wav(audio: bytes, mime: str) -> bytes:
    """Convierte a WAV 16 kHz mono con ffmpeg (para formatos que el proveedor no acepta, p. ej. WebM en Gemini)."""
    if not shutil.which("ffmpeg"):
        raise ProviderError(415, f"El formato {mime} requiere ffmpeg en el servidor para convertirlo a WAV")
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, f"in.{EXT.get(mime, 'bin')}")
        dst = os.path.join(d, "out.wav")
        with open(src, "wb") as f:
            f.write(audio)
        r = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", src, "-ac", "1", "-ar", "16000", dst],
                           capture_output=True, timeout=15)
        if r.returncode != 0 or not os.path.exists(dst):
            raise ProviderError(422, "No se pudo leer el audio (¿grabación incompleta?)")
        with open(dst, "rb") as f:
            return f.read()


def duracion_s(audio: bytes, mime: str) -> Optional[float]:
    """Duración real del audio con ffprobe, si está instalado. None si no se puede medir."""
    if not shutil.which("ffprobe"):
        return None
    with tempfile.NamedTemporaryFile(suffix=f".{EXT.get(mime, 'bin')}") as f:
        f.write(audio)
        f.flush()
        r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f.name],
                           capture_output=True, text=True, timeout=10)
        try:
            return float(r.stdout.strip())
        except ValueError:
            # WebM de MediaRecorder a veces no trae duración en la cabecera: se decodifica para medirla
            r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "packet=pts_time", "-of", "csv=p=0", f.name],
                               capture_output=True, text=True, timeout=10)
            tiempos = [float(x) for x in r.stdout.split() if x.replace('.', '', 1).isdigit()]
            return max(tiempos) if tiempos else None


class GroqProvider:
    nombre = "groq"

    def __init__(self) -> None:
        self.key = os.getenv("GROQ_API_KEY", "").strip()
        self.stt_model = os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo").strip()
        self.chat_model = os.getenv("GROQ_CHAT_MODEL", "llama-3.3-70b-versatile").strip()

    @property
    def configurado(self) -> bool:
        return bool(self.key and self.chat_model)

    @property
    def modelo(self) -> str:
        return f"{self.stt_model} + {self.chat_model or '(sin modelo de chat)'}"

    def _client(self):
        if not self.configurado:
            raise ProviderError(503, "Groq no está configurado en el servidor (GROQ_API_KEY / GROQ_CHAT_MODEL)")
        from groq import Groq
        return Groq(api_key=self.key, timeout=15.0, max_retries=0)

    def interpretar_audio(self, audio: bytes, mime: str, permitidos: list[str]) -> Resultado:
        client = self._client()
        try:
            t = client.audio.transcriptions.create(
                file=(f"voz.{EXT.get(mime, 'webm')}", audio), model=self.stt_model,
                language="es", response_format="json")
        except Exception as e:  # noqa: BLE001
            raise traducir_groq(e) from e
        texto = (getattr(t, "text", "") or "").strip()
        r = self._chat(client, texto, permitidos)
        return Resultado(r, texto, self.modelo)

    def interpretar_texto(self, texto: str, permitidos: list[str]) -> Resultado:
        client = self._client()
        return Resultado(self._chat(client, texto, permitidos), texto, self.chat_model)

    def _chat(self, client, texto: str, permitidos: list[str]) -> str:
        if not texto:
            return '{"valido": false, "transcripcion": "", "codigo": null, "duracion_ms": 0}'
        try:
            c = client.chat.completions.create(
                model=self.chat_model, temperature=0,
                messages=[{"role": "system", "content": instruccion(permitidos)}, {"role": "user", "content": texto}],
                response_format={"type": "json_object"})
        except Exception as e:  # noqa: BLE001
            raise traducir_groq(e) from e
        return c.choices[0].message.content or ""


def traducir_groq(e: Exception) -> ProviderError:
    import groq
    if isinstance(e, groq.RateLimitError):
        return ProviderError(429, "Cuota gratuita de Groq agotada (429). Espera o cambia de proveedor; no se activan pagos.")
    if isinstance(e, groq.APITimeoutError):
        return ProviderError(504, "Groq no respondió a tiempo")
    if isinstance(e, groq.AuthenticationError):
        return ProviderError(503, "Clave de Groq inválida en el servidor")
    if isinstance(e, (groq.BadRequestError, groq.NotFoundError)):
        return ProviderError(502, f"Groq rechazó la solicitud: {str(e)[:160]}")
    if isinstance(e, groq.APIConnectionError):
        return ProviderError(502, "Sin conexión con Groq")
    return ProviderError(502, f"Error de Groq: {type(e).__name__}")


class GeminiProvider:
    nombre = "gemini"

    def __init__(self) -> None:
        self.key = os.getenv("GEMINI_API_KEY", "").strip()
        self.model = os.getenv("GEMINI_MODEL", "").strip()

    @property
    def configurado(self) -> bool:
        return bool(self.key and self.model)

    @property
    def modelo(self) -> str:
        return self.model or "(sin modelo)"

    def _client(self):
        if not self.configurado:
            raise ProviderError(503, "Gemini no está configurado en el servidor (GEMINI_API_KEY / GEMINI_MODEL)")
        from google import genai
        from google.genai import types
        return genai.Client(api_key=self.key, http_options=types.HttpOptions(timeout=15000))

    def _generar(self, contenido: list) -> str:
        from google.genai import types
        client = self._client()
        try:
            r = client.models.generate_content(
                model=self.model, contents=contenido,
                config=types.GenerateContentConfig(response_mime_type="application/json", temperature=0))
        except Exception as e:  # noqa: BLE001
            raise traducir_gemini(e) from e
        return r.text or ""

    def interpretar_audio(self, audio: bytes, mime: str, permitidos: list[str]) -> Resultado:
        from google.genai import types
        if mime not in GEMINI_MIME:                     # WebM / MP4 de MediaRecorder -> WAV
            audio, mime = a_wav(audio, mime), "audio/wav"
        contenido = [instruccion(permitidos) + "\nTranscribe el audio y aplica las reglas.",
                     types.Part.from_bytes(data=audio, mime_type=mime)]
        return Resultado(self._generar(contenido), None, self.modelo)

    def interpretar_texto(self, texto: str, permitidos: list[str]) -> Resultado:
        contenido = [instruccion(permitidos) + f"\nInstrucción escrita del usuario: «{texto}»"]
        return Resultado(self._generar(contenido), texto, self.modelo)


def traducir_gemini(e: Exception) -> ProviderError:
    from google.genai import errors
    code = getattr(e, "code", None)
    if code == 429:
        return ProviderError(429, "Cuota gratuita de Gemini agotada (429). Espera o cambia de proveedor; no se activan pagos.")
    if code in (401, 403):
        return ProviderError(503, "Clave de Gemini inválida o sin permiso para ese modelo")
    if code == 404:
        return ProviderError(502, "El modelo de Gemini configurado no existe o no está disponible en el plan gratuito")
    if isinstance(e, errors.APIError):
        return ProviderError(502, f"Gemini rechazó la solicitud ({code})")
    if "timeout" in type(e).__name__.lower() or "Timeout" in str(e):
        return ProviderError(504, "Gemini no respondió a tiempo")
    return ProviderError(502, f"Error de Gemini: {type(e).__name__}")


def proveedores() -> dict:
    return {"groq": GroqProvider(), "gemini": GeminiProvider()}
