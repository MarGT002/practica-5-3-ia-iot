/**
 * Configuración central (sin secretos). Todo lo ajustable de la práctica 5.3 vive aquí.
 * Las claves de IA NUNCA están en el navegador: solo el servicio auxiliar (EC2) las conoce.
 */
const API_HOST = 'appt1.deguel.site';

// Pruebas locales: ?api=http://127.0.0.1:8000&voz=http://127.0.0.1:8001 (solo se acepta localhost/127.0.0.1).
const local = (k) => {
  try {
    const v = new URLSearchParams(location.search).get(k);
    if (!v) return null;
    const u = new URL(v);
    return ['localhost', '127.0.0.1'].includes(u.hostname) ? u.origin : null;
  } catch { return null; }
};
const apiOverride = local('api');

export const CONFIG = Object.freeze({
  APP: 'Voz IoT · Práctica 5.3',
  AUTHOR: 'Mario García Terrazas',

  API_BASE_URL: apiOverride ?? `https://${API_HOST}`,
  WS_BASE_URL: apiOverride ? apiOverride.replace(/^http/, 'ws') : `wss://${API_HOST}`,
  // Servicio auxiliar de IA (FastAPI aparte, mismo dominio detrás de Caddy en /voice/)
  VOICE_BASE_URL: local('voz') ?? apiOverride ?? `https://${API_HOST}`,
  SWAGGER_URL: `https://${API_HOST}/docs`,
  VOICE_SWAGGER_URL: `https://${API_HOST}/voice/docs`,

  // Contratos reales del backend (las 21 APIs). No se inventan rutas.
  ENDPOINTS: Object.freeze({
    HEALTH: '/health',
    HEALTH_DB: '/health/db',
    LOGIN: '/auth/login',
    LOGOUT: '/auth/logout',
    ME: '/auth/me',
    RESERVA: '/invitado/reserva',
    UNIDADES_ADMIN: '/admin/unidades',
    MIS_VEHICULOS: '/mis-vehiculos',
    VEHICULO: '/vehiculos/{id}',
    COMANDOS: '/vehiculos/{id}/comandos',
    MOVIMIENTO: '/vehiculos/{id}/movimientos',          // POST {"id_comando", "origen"} -> 201
    WS_VEHICULO: '/ws/vehiculos/{id}',                  // ?token=… ; eventos JSON con "tipo"
    // Servicio auxiliar (ruta NUEVA, no es parte de las 21 APIs; solo propone, no ejecuta)
    VOICE_HEALTH: '/voice/health',
    VOICE_INTERPRET: '/voice/interpret'
  }),

  ORIGEN: 'WEB_VOZ',             // campo "origen" del movimiento (patrón ^[A-Za-z0-9_-]+$, máx. 30)
  TOKEN_KEY: 'iot53.sesion',
  TIMEOUT_MS: 6000,
  VOICE_TIMEOUT_MS: 25000,       // la IA puede tardar; el servicio corta a los 20 s
  HEALTH_INTERVAL_MS: 20000,
  EVENT_WAIT_MS: 3000,

  // Vehículo físico: true = se puede armar aunque el ESP8266 de la unidad esté en línea (el carrito real se mueve).
  // Con false se vuelve al modo de la práctica: si el ESP está en línea no se permite armar.
  ALLOW_HARDWARE: true,

  WS: Object.freeze({ BACKOFF_MS: [1000, 2000, 4000, 8000, 16000], MAX_ATTEMPTS: 5 }),

  AUDIO: Object.freeze({
    MAX_MS: 8000,                // la grabación se detiene sola a los 8 s
    MAX_BYTES: 2 * 1024 * 1024,  // 2 MB
    MIN_MS: 400,                 // menos que esto = audio incompleto, no se envía
    SILENCE_RMS: 0.015,          // si el nivel nunca supera esto = silencio, no se envía a la IA
    MIME_PREFERIDOS: Object.freeze(['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/mpeg'])
  }),

  CONTROL: Object.freeze({
    PROPOSAL_TTL_MS: 15000,      // una propuesta sin confirmar caduca
    DURATION_MIN_MS: 500,        // duración simulada permitida para un pulso (contrato de la IA)
    DURATION_MAX_MS: 1000,
    // Funciones de un toque: no llevan DETENER automático (el ESP las mantiene un instante por sí mismo)
    TOGGLES: Object.freeze(['ENCENDER', 'LUCES', 'BOCINA', 'DEMO'])
  }),

  PROVIDERS: Object.freeze([
    Object.freeze({ id: 'groq', nombre: 'Groq · Whisper + chat' }),
    Object.freeze({ id: 'gemini', nombre: 'Gemini · audio directo' })
  ]),
  STOP_COMMAND: 'DETENER'
});

export const route = (key, params = {}) =>
  CONFIG.ENDPOINTS[key].replace(/\{(\w+)\}/g, (_, k) => encodeURIComponent(String(params[k])));
