"""Servicio auxiliar con proveedor y API principal falsos (sin red ni claves)."""
import io
import json
import pytest
from fastapi.testclient import TestClient

import main
from providers import ProviderError, Resultado

CAT = ["AVANZAR", "RETROCEDER", "SUBIR_BRAZO", "LUCES", "DETENER"]


class Falso:
    configurado = True
    modelo = "falso"

    def __init__(self):
        self.salida = '{"valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 800}'
        self.error = None
        self.trans = "avanza"

    def interpretar_audio(self, audio, mime, permitidos):
        if self.error:
            raise self.error
        return Resultado(self.salida, self.trans, self.modelo)

    def interpretar_texto(self, texto, permitidos):
        if self.error:
            raise self.error
        return Resultado(self.salida, texto, self.modelo)


@pytest.fixture
def cli(monkeypatch):
    f = Falso()
    monkeypatch.setitem(main.PROVEEDORES, "groq", f)
    main.app.dependency_overrides[main.usuario_actual] = lambda: main.Usuario({"id_usuario": 1, "tipo": "USUARIO"}, token="t")

    async def cat(u, i):
        if i == 99:
            from fastapi import HTTPException
            raise HTTPException(403, "Sin acceso a esa unidad")
        return CAT
    monkeypatch.setattr(main, "catalogo", cat)
    monkeypatch.setattr(main, "duracion_s", lambda d, m: 1.5)
    main._minuto.clear(); main._dia.clear()
    c = TestClient(main.app)
    c.falso = f
    yield c
    main.app.dependency_overrides.clear()


def audio(n=5000):
    return {"audio": ("voz.webm", io.BytesIO(b"\x1aE\xdf\xa3" + b"0" * n), "audio/webm;codecs=opus")}


def test_audio_valido(cli):
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1}, files=audio())
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["valido"] and b["codigo"] == "AVANZAR" and b["entrada"] == "audio" and b["duracion_ms"] == 800


def test_texto_de_prueba(cli):
    cli.falso.salida = '{"valido": true, "transcripcion": "prende las luces", "codigo": "LUCES", "duracion_ms": 500}'
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "prende las luces"})
    assert r.status_code == 200 and r.json()["codigo"] == "LUCES" and r.json()["entrada"] == "texto"


def test_rechazo_no_genera_codigo(cli):
    cli.falso.salida = '{"valido": true, "transcripcion": "x", "codigo": "DEMO", "duracion_ms": 800}'   # DEMO no está en CAT
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "haz la demo"})
    assert r.status_code == 200 and r.json()["valido"] is False and r.json()["codigo"] is None


@pytest.mark.parametrize("files,status", [
    ({"audio": ("x.txt", io.BytesIO(b"0" * 5000), "text/plain")}, 415),
    ({"audio": ("x.webm", io.BytesIO(b"0" * 10), "audio/webm")}, 422),
    ({"audio": ("x.webm", io.BytesIO(b"0" * (2 * 1024 * 1024 + 10)), "audio/webm")}, 413),
])
def test_validacion_de_audio(cli, files, status):
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1}, files=files)
    assert r.status_code == status, r.text


def test_audio_demasiado_largo(cli, monkeypatch):
    monkeypatch.setattr(main, "duracion_s", lambda d, m: 12.0)
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1}, files=audio())
    assert r.status_code == 413


def test_audio_y_texto_a_la_vez_o_ninguno(cli):
    assert cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1}).status_code == 422
    assert cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "avanza"}, files=audio()).status_code == 422


def test_proveedor_desconocido(cli):
    assert cli.post("/voice/interpret", data={"proveedor": "openai", "id_vehiculo": 1, "texto": "avanza"}).status_code == 422


def test_sin_acceso_a_la_unidad(cli):
    assert cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 99, "texto": "avanza"}).status_code == 403


@pytest.mark.parametrize("err,status", [(ProviderError(429, "cuota"), 429), (ProviderError(504, "lento"), 504), (ProviderError(503, "sin clave"), 503)])
def test_errores_del_proveedor(cli, err, status):
    cli.falso.error = err
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "avanza"})
    assert r.status_code == status


def test_json_invalido_de_la_ia_es_502(cli):
    cli.falso.salida = "claro, voy a avanzar"
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "avanza"})
    assert r.status_code == 502 and "JSON" in r.json()["detail"]


def test_timeout(cli, monkeypatch):
    import time
    monkeypatch.setattr(main, "IA_TIMEOUT_S", 0.2)
    cli.falso.interpretar_texto = lambda t, p: (time.sleep(1), Resultado("{}", t, "x"))[1]
    r = cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "avanza"})
    assert r.status_code == 504


def test_limite_por_usuario(cli, monkeypatch):
    monkeypatch.setattr(main, "RATE_PER_MIN", 3)
    codes = [cli.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "avanza"}).status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]


def test_sin_sesion():
    c = TestClient(main.app)
    assert c.post("/voice/interpret", data={"proveedor": "groq", "id_vehiculo": 1, "texto": "avanza"}).status_code == 401


def test_health_no_expone_claves(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "secreta")
    r = TestClient(main.app).get("/voice/health")
    assert r.status_code == 200 and "secreta" not in r.text
