/**
 * Configuración del gemelo digital (práctica 5.4). La misma copia se usa en CONTROL, /cv/, /sensores/, /voz/ y /3d/.
 *
 * Escala real en metros (modelo de la excavadora 970, ver modelo/MEDIDAS.md).
 * Las VELOCIDADES son estimadas: el carrito no tiene sensores; se calibran midiendo tiempo y distancia
 * en pruebas breves (práctica 5.4, prueba F) y se ajustan aquí.
 */
export const TWIN_CONFIG = Object.freeze({
  MODEL_FILE: 'excavadora_970.glb',

  MOTION: Object.freeze({
    // Firmware (excavadora_completo.ino): cada orden enciende su salida durante duracion_ms
    // (1000 ms si no viene; ENCENDER 1000, DEMO 1500) o hasta DETENER.
    DEFAULT_MS: 1000,
    DEFAULT_MS_BY: Object.freeze({ ENCENDER: 1000, DEMO: 1500 }),
    MAX_MS: 10000,                // duración máxima autorizada de un pulso (no se prolonga más aunque no llegue STOP)

    // Orugas (cinemática diferencial: v = (vR + vL) / 2, ω = (vR − vL) / separación)
    TRACK_GAUGE_M: 0.037,         // separación entre centros de oruga (medida)
    SPEED_M_S: 0.06,              // avance/retroceso (estimado)
    TURN_DEG_S: 45,               // giro sobre su eje (estimado)
    ARENA_M: 0.6,                 // el modelo no sale de un cuadro de ±0.6 m

    // Plataforma
    CABIN_DEG_S: 40,              // estimado

    // Brazo: CÍCLICO como el del carrito (mantener BAJAR baja, llega abajo y vuelve a subir)
    BOOM_CYCLE_S: 4,              // estimado
    BOOM_MIN_DEG: 25,             // con menos el cucharón tocaría el suelo (calculado con el modelo)
    BOOM_MAX_DEG: 62,
    BOOM_REST_DEG: 33,            // pose inicial (foto lateral)
    // Balancín y cucharón no tienen comando propio en el catálogo: quedan fijos en su pose
    STICK_DEG: -120,
    BUCKET_DEG: -35,

    HORN_MS: 1000,
    // Demo interna del carrito (código 13), según la observó el autor en su carrito real:
    // avanza (~5–8 cm) y regresa; gira a la izquierda y a la derecha; cabina a la izquierda y a la derecha;
    // sube y baja el brazo. Todo regresa a la posición original; no usa luces ni bocina.
    // Las duraciones son estimadas (se ajustan cronometrando el carrito).
    DEMO_SEQUENCE: Object.freeze([
      ['AVANZAR', 1100], ['RETROCEDER', 1100],
      ['GIRAR_IZQUIERDA', 1000], ['GIRAR_DERECHA', 1000],
      ['ABRIR_PALA', 1000], ['CERRAR_PALA', 1000],
      ['SUBIR_BRAZO', 1000], ['BAJAR_BRAZO', 1000]
    ]),
    DEMO_PAUSE_MS: 250
  }),

  // Códigos reales del catálogo (GET /vehiculos/{id}/comandos) -> nombre. El firmware decide por código.
  CODES: Object.freeze({
    1: 'AVANZAR', 2: 'RETROCEDER', 3: 'GIRAR_IZQUIERDA', 4: 'GIRAR_DERECHA', 5: 'SUBIR_BRAZO', 6: 'BAJAR_BRAZO',
    7: 'ABRIR_PALA', 8: 'CERRAR_PALA', 9: 'DETENER', 10: 'ENCENDER', 11: 'LUCES', 12: 'BOCINA', 13: 'DEMO'
  }),
  LABELS: Object.freeze({
    AVANZAR: 'Avanzar', RETROCEDER: 'Retroceder', GIRAR_IZQUIERDA: 'Girar izquierda', GIRAR_DERECHA: 'Girar derecha',
    SUBIR_BRAZO: 'Subir brazo', BAJAR_BRAZO: 'Bajar brazo', ABRIR_PALA: 'Cabina izquierda', CERRAR_PALA: 'Cabina derecha',
    DETENER: 'Detener', ENCENDER: 'Encender', LUCES: 'Luces', BOCINA: 'Bocina', DEMO: 'Demo'
  })
});
