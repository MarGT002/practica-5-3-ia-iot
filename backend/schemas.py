"""
Contrato de la IA y validación independiente del modelo.

La IA solo PROPONE: {valido, transcripcion, codigo, duracion_ms}. Aquí se valida con Pydantic estricto y después
con reglas propias (catálogo real de la unidad, rango de duración, negaciones, órdenes múltiples, silencio).
Nada de lo que devuelva el modelo se ejecuta: no se aceptan rutas, SQL ni código; solo un nombre del catálogo.
"""
from __future__ import annotations

import json
import re
import unicodedata
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, ValidationError

DURACION_MIN_MS = 500
DURACION_MAX_MS = 1000
DURACION_DEFECTO_MS = 800

# Descripción en lenguaje natural de cada comando real del catálogo (los nombres y códigos vienen de la API).
# Los códigos 7 y 8 se llaman ABRIR_PALA / CERRAR_PALA, pero el firmware los conecta a la rotación de la cabina.
DESCRIPCIONES = {
    "AVANZAR": "avanzar / ir hacia adelante / ir hacia enfrente",
    "RETROCEDER": "retroceder / ir hacia atrás / reversa",
    "GIRAR_IZQUIERDA": "girar todo el vehículo (orugas) a la izquierda",
    "GIRAR_DERECHA": "girar todo el vehículo (orugas) a la derecha",
    "SUBIR_BRAZO": "subir o levantar el brazo, la pala o la garra",
    "BAJAR_BRAZO": "bajar el brazo, la pala o la garra",
    "ABRIR_PALA": "girar o rotar SOLO la cabina hacia la izquierda",
    "CERRAR_PALA": "girar o rotar SOLO la cabina hacia la derecha",
    "DETENER": "detenerse / parar / alto / frenar",
    "ENCENDER": "encender o apagar el vehículo",
    "LUCES": "prender o apagar las luces",
    "BOCINA": "sonar la bocina / el claxon / pitar",
    "DEMO": "iniciar la demostración del carrito",
}


class PropuestaIA(BaseModel):
    """Lo que debe devolver el modelo. Estricto: tipos exactos y sin campos extra."""
    model_config = ConfigDict(extra="forbid", strict=True)
    valido: StrictBool
    transcripcion: StrictStr = Field(max_length=500)
    codigo: Optional[StrictStr] = Field(default=None, max_length=40)
    duracion_ms: StrictInt


class Propuesta(BaseModel):
    """Respuesta del servicio auxiliar al navegador (ya validada)."""
    valido: bool
    transcripcion: str
    codigo: Optional[str]
    duracion_ms: int
    motivo: Optional[str] = None
    proveedor: Literal["groq", "gemini"]
    modelo: str
    entrada: Literal["audio", "texto"]
    latencia_ms: int = 0


def _norm(t: str) -> str:
    t = unicodedata.normalize("NFD", t.lower())
    return "".join(c for c in t if unicodedata.category(c) != "Mn")


_NEGACION = re.compile(r"\b(no|nunca|jamas|tampoco|ni)\b")
_MULTIPLE = re.compile(r"\b(luego|despues|y\s+despues|y\s+luego|tambien|ademas|primero|al\s+final|y\s+(?:avanza|retrocede|gira|sube|baja|prende|enciende|apaga|toca|suena|detente|para))\b")
_PALABRAS = re.compile(r"[a-z0-9]+")


def reglas_texto(transcripcion: str) -> Optional[str]:
    """Rechazos que NO dependen del modelo. Devuelve el motivo o None."""
    t = _norm(transcripcion or "").strip()
    palabras = _PALABRAS.findall(t)
    if len(palabras) == 0:
        return "silencio o audio sin palabras"
    if _NEGACION.search(t):
        return "la instrucción contiene una negación"
    if _MULTIPLE.search(t):
        return "parece contener más de una orden"
    if len(palabras) > 25:
        return "instrucción demasiado larga (probablemente conversación)"
    return None


def interpretar_json(texto: str) -> PropuestaIA:
    """Convierte la salida del modelo en PropuestaIA. Lanza ValueError si no es JSON válido o no cumple el esquema."""
    if not isinstance(texto, str) or not texto.strip():
        raise ValueError("respuesta vacía del modelo")
    s = texto.strip()
    if s.startswith("```"):                                  # algunos modelos envuelven en bloque de código
        s = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", s)
    try:
        datos = json.loads(s)
    except json.JSONDecodeError as e:
        raise ValueError(f"JSON inválido: {e.msg}") from e
    if not isinstance(datos, dict):
        raise ValueError("el JSON no es un objeto")
    try:
        return PropuestaIA.model_validate(datos)
    except ValidationError as e:
        raise ValueError(f"JSON fuera del contrato: {e.errors()[0]['loc']} {e.errors()[0]['msg']}") from e


def validar(propuesta: PropuestaIA, permitidos: set[str], transcripcion_real: Optional[str] = None) -> tuple[bool, Optional[str], Optional[str], int]:
    """
    Validación final, independiente de lo que diga el modelo.
    Devuelve (valido, codigo, motivo, duracion_ms).
    """
    texto = transcripcion_real if transcripcion_real is not None else propuesta.transcripcion
    motivo = reglas_texto(texto)
    if motivo:
        return False, None, motivo, 0
    if not propuesta.valido:
        return False, None, "la IA no reconoció una orden única del catálogo", 0
    codigo = (propuesta.codigo or "").strip().upper()
    if not codigo:
        return False, None, "la IA no propuso un código", 0
    if codigo not in permitidos:
        return False, None, f"código «{codigo[:40]}» fuera del catálogo de la unidad", 0
    d = propuesta.duracion_ms
    if d < DURACION_MIN_MS or d > DURACION_MAX_MS:
        return False, None, f"duración {d} ms fuera del rango {DURACION_MIN_MS}–{DURACION_MAX_MS} ms", 0
    return True, codigo, None, d


def instruccion(permitidos: list[str]) -> str:
    """Instrucción común para Gemini y Groq (system prompt)."""
    lineas = "\n".join(f"- {c}: {DESCRIPCIONES.get(c, c.replace('_', ' ').lower())}" for c in permitidos)
    return f"""Eres el intérprete de voz de una excavadora de juguete controlada por internet.
Recibes UNA instrucción hablada en español (puede ser informal o con ruido) y debes convertirla en a lo más UN comando del catálogo autorizado.

Catálogo autorizado (usa exactamente estos códigos):
{lineas}

Responde SOLO con un objeto JSON, sin texto adicional, con exactamente estas claves:
{{"valido": true|false, "transcripcion": "<lo que entendiste, en español>", "codigo": "<CÓDIGO del catálogo>" | null, "duracion_ms": <entero>}}

Reglas:
- "valido" es true solo si hay exactamente una orden clara que corresponde a un código del catálogo.
- Si la instrucción está negada ("no avances"), es ambigua, contiene varias órdenes, es conversación casual, silencio, ruido o pide algo fuera del catálogo: "valido": false y "codigo": null.
- Nunca inventes códigos, rutas, SQL ni código de programación.
- "duracion_ms" entre {DURACION_MIN_MS} y {DURACION_MAX_MS} (usa {DURACION_DEFECTO_MS} si no se indica otra cosa; "un poco" = {DURACION_MIN_MS}, "más tiempo" = {DURACION_MAX_MS}). Si "valido" es false usa 0.
- "girar" sin decir "cabina" se refiere a las orugas (GIRAR_IZQUIERDA / GIRAR_DERECHA) si existen en el catálogo.
Ejemplo: {{"valido": true, "transcripcion": "levanta el brazo", "codigo": "SUBIR_BRAZO", "duracion_ms": {DURACION_DEFECTO_MS}}}"""
