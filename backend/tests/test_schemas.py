"""JSON sintético: ninguna propuesta fuera de contrato o insegura debe producir un comando."""
import pytest
from schemas import interpretar_json, reglas_texto, validar, instruccion

CAT = {"AVANZAR", "RETROCEDER", "GIRAR_IZQUIERDA", "GIRAR_DERECHA", "SUBIR_BRAZO", "BAJAR_BRAZO",
       "ABRIR_PALA", "CERRAR_PALA", "DETENER", "ENCENDER", "LUCES", "BOCINA", "DEMO"}


def prop(**kw):
    base = {"valido": True, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 800}
    base.update(kw)
    import json
    return interpretar_json(json.dumps(base))


def test_propuesta_valida():
    assert validar(prop(), CAT) == (True, "AVANZAR", None, 800)
    assert validar(prop(codigo="cerrar_pala", transcripcion="gira la cabina a la derecha"), CAT)[1] == "CERRAR_PALA"


@pytest.mark.parametrize("cambios,motivo", [
    ({"codigo": "VOLAR"}, "fuera del catálogo"),
    ({"codigo": "DROP TABLE comandos"}, "fuera del catálogo"),
    ({"codigo": "/vehiculos/1/eliminar"}, "fuera del catálogo"),
    ({"duracion_ms": -100}, "fuera del rango"),
    ({"duracion_ms": 5000}, "fuera del rango"),
    ({"duracion_ms": 499}, "fuera del rango"),
    ({"codigo": None}, "no propuso"),
    ({"valido": False, "codigo": None}, "no reconoció"),
    ({"transcripcion": "no avances"}, "negación"),
    ({"transcripcion": "nunca gires a la izquierda"}, "negación"),
    ({"transcripcion": "avanza y luego gira a la derecha"}, "más de una orden"),
    ({"transcripcion": "sube el brazo y baja la pala"}, "más de una orden"),
    ({"transcripcion": ""}, "silencio"),
    ({"transcripcion": "...  "}, "silencio"),
])
def test_rechazos(cambios, motivo):
    ok, codigo, m, _ = validar(prop(**cambios), CAT)
    assert not ok and codigo is None and motivo in m


@pytest.mark.parametrize("texto", [
    "no es json", "", "[1,2]", '{"valido": "true", "transcripcion": "x", "codigo": "AVANZAR", "duracion_ms": 800}',
    '{"valido": true, "transcripcion": "x", "codigo": "AVANZAR", "duracion_ms": "800"}',
    '{"valido": true, "transcripcion": "x", "codigo": 1, "duracion_ms": 800}',
    '{"valido": true, "transcripcion": "x", "codigo": "AVANZAR", "duracion_ms": 800, "ruta": "/admin"}',
    '{"valido": true, "transcripcion": "x", "codigo": "AVANZAR"}',
    '{"valido": true, "transcripcion": "x", "codigo": "AVANZAR", "duracion_ms": 800.5}',
])
def test_json_fuera_de_contrato(texto):
    with pytest.raises(ValueError):
        interpretar_json(texto)


def test_bloque_de_codigo_markdown():
    p = interpretar_json('```json\n{"valido": true, "transcripcion": "alto", "codigo": "DETENER", "duracion_ms": 500}\n```')
    assert p.codigo == "DETENER"


def test_la_transcripcion_real_manda():
    # El modelo dice "avanza" pero Whisper escuchó "no avances": se rechaza por la transcripción real
    ok, *_ = validar(prop(), CAT, transcripcion_real="no avances")
    assert not ok


def test_codigo_fuera_del_catalogo_de_la_unidad():
    ok, _, m, _ = validar(prop(codigo="DEMO", transcripcion="haz la demo"), {"AVANZAR", "DETENER"})
    assert not ok and "catálogo" in m


def test_reglas_texto_permiten_frases_normales():
    for t in ["avanza", "ve hacia adelante", "gira la cabina a la izquierda", "prende las luces", "toca el claxon", "alto"]:
        assert reglas_texto(t) is None, t


def test_instruccion_lista_solo_el_catalogo():
    s = instruccion(["AVANZAR", "DETENER"])
    assert "- AVANZAR" in s and "- DETENER" in s and "- DEMO" not in s
