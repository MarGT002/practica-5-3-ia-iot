import { CONFIG, route } from './config.js';

/**
 * Cliente WebSocket (WSS) del backend: /ws/vehiculos/{id}?token=…
 *  - Estados: OFFLINE | CONNECTING | ONLINE | RETRY | FAILED
 *  - Reconexión con espera creciente y límite. Cierres de seguridad (4401/4403/4404/4408) no se reintentan.
 *  - Filtra por vehículo y valida el tipo; los mensajes se entregan como objetos planos (nunca HTML).
 *  - Reconectar NO reproduce comandos: el controlador queda desarmado.
 */
const TIPOS = new Set(['estado', 'movimiento', 'demo_inicio', 'demo_movimiento', 'demo_fin', 'demo_cancelada', 'error',
  'dispositivo', 'acceso_revocado', 'reserva_fin']);
const FATAL = { 4401: 'sesión inválida o expirada', 4403: 'sin permiso para esta unidad', 4404: 'unidad inexistente o ajena', 4408: 'prueba de invitado terminada' };

export class WsClient {
  #ws = null;
  #id = null;
  #token = null;
  #attempt = 0;
  #timer = 0;
  #manual = false;
  status = 'OFFLINE';

  /** @param {{onStatus?:Function, onMessage?:Function, onLog?:Function, base?:string}} handlers */
  constructor(handlers = {}) {
    Object.assign(this, handlers);
    this.base ??= CONFIG.WS_BASE_URL;
  }

  connect(vehicleId, token) {
    this.disconnect();
    this.#manual = false;
    this.#id = vehicleId;
    this.#token = token;
    this.#attempt = 0;
    this.#open();
  }

  /** Reintento manual tras agotar el límite. */
  retry() { if (this.#id && this.#token) this.connect(this.#id, this.#token); }

  disconnect() {
    this.#manual = true;
    clearTimeout(this.#timer);
    if (this.#ws) {
      const ws = this.#ws;
      this.#ws = null;
      try { ws.close(1000, 'cierre normal'); } catch { /* */ }
    }
    this.#set('OFFLINE');
  }

  #open() {
    this.#set(this.#attempt ? 'RETRY' : 'CONNECTING');
    const url = `${this.base}${route('WS_VEHICULO', { id: this.#id })}?token=${encodeURIComponent(this.#token)}`;
    let ws;
    try { ws = new WebSocket(url); } catch { this.#schedule('URL WSS inválida'); return; }
    this.#ws = ws;
    ws.onopen = () => {
      if (this.#ws !== ws) return;
      this.#attempt = 0;
      this.#set('ONLINE');
      this.onLog?.('info', 'WSS conectado');
    };
    ws.onmessage = (ev) => {
      if (this.#ws !== ws) return;
      let m;
      try { m = JSON.parse(ev.data); } catch { this.onLog?.('warn', 'Mensaje WSS no JSON descartado'); return; }
      if (!m || typeof m !== 'object' || !TIPOS.has(m.tipo)) return;
      if (Number(m.id_vehiculo) !== Number(this.#id)) return;           // otro vehículo: se ignora
      this.onMessage?.(m);
    };
    ws.onerror = () => { /* el detalle llega en onclose */ };
    ws.onclose = (ev) => {
      if (this.#ws !== ws) return;
      this.#ws = null;
      if (this.#manual) return;
      if (FATAL[ev.code]) {
        this.#set('FAILED', `WSS cerrado (${ev.code}): ${FATAL[ev.code]}`);
        return;
      }
      this.#schedule(`WSS desconectado (código ${ev.code})`);
    };
  }

  #schedule(reason) {
    const steps = CONFIG.WS.BACKOFF_MS;
    if (this.#attempt >= CONFIG.WS.MAX_ATTEMPTS) {
      this.#set('FAILED', `${reason}. Se agotaron ${CONFIG.WS.MAX_ATTEMPTS} reintentos.`);
      return;
    }
    const wait = steps[Math.min(this.#attempt, steps.length - 1)];
    this.#attempt += 1;
    this.#set('RETRY', `${reason}. Reintento ${this.#attempt}/${CONFIG.WS.MAX_ATTEMPTS} en ${wait / 1000} s`);
    this.#timer = setTimeout(() => this.#open(), wait);
  }

  #set(status, reason = '') {
    const prev = this.status;
    this.status = status;
    if (prev !== status || reason) this.onStatus?.(status, prev, reason);
  }
}
