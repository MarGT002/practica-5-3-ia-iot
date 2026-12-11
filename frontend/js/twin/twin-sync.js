import { TwinMotion } from './twin-motion.js';

/**
 * Sincronización del gemelo — SIN DOM y SIN three.js.
 *
 * Modos:
 *   DEMO  → solo órdenes locales (simulador). Los movimientos que lleguen por WSS NO mueven el modelo (DEMO aislado).
 *   REAL  → solo eventos WSS válidos mueven el modelo (nunca un clic ni una respuesta HTTP).
 * Validación de eventos WSS: tipo permitido, vehículo correcto, código conocido, sin duplicados y sin eventos
 * obsoletos (más viejos que el último aplicado, por su timestamp del servidor). DETENER siempre se aplica.
 * Al perder la conexión: el modelo se detiene y la pose queda marcada como DESCONOCIDA; al reconectar no se
 * reproducen órdenes antiguas.
 */
export const MODES = Object.freeze({ DEMO: 'DEMO', REAL: 'REAL' });
const TYPES = Object.freeze(['movimiento', 'demo_movimiento', 'detener']);
const DUP_WINDOW_MS = 10000;

export class TwinSync {
  #cfg;
  #seen = new Map();          // clave del evento -> hora local de recepción
  #lastTs = -Infinity;        // timestamp (servidor) del último evento aplicado
  #pendingRender = null;      // hora de recepción del último evento aún no dibujado

  constructor(cfg, { mode = MODES.DEMO, vehicleId = null } = {}) {
    this.#cfg = cfg;
    this.motion = new TwinMotion(cfg.MOTION);
    this.mode = mode;
    this.vehicleId = vehicleId;
    this.connected = false;
    this.poseUnknown = false;
    this.last = null;          // { name, source, via: 'WSS'|'LOCAL', at }
    this.latencyMs = null;     // recepción del evento -> primer cuadro dibujado
    this.counts = { applied: 0, duplicate: 0, stale: 0, invalid: 0, ignored: 0 };
    this.onChange = () => {};
  }

  get state() { return this.motion.state; }

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.motion.stop();                       // cambiar de modo detiene (no arrastra movimientos de un modo al otro)
    this.#emit('mode');
  }

  setVehicle(id) {
    this.vehicleId = id;
    this.#seen.clear();
    this.#lastTs = -Infinity;
    this.motion.reset();
    this.poseUnknown = false;
    this.last = null;
    this.#emit('vehicle');
  }

  /** Nombre del comando: primero por código (como el firmware) y después por nombre. */
  nameOf(ev) {
    const byCode = this.#cfg.CODES[Number(ev?.codigo)];
    if (byCode) return byCode;
    const n = typeof ev?.comando === 'string' ? ev.comando.trim().toUpperCase() : '';
    return Object.values(this.#cfg.CODES).includes(n) ? n : null;
  }

  /**
   * Orden local (DEMO): la página la simuló sin llamar a la API.
   * @returns {boolean} si se aplicó
   */
  local(name, now, ms) {
    if (this.mode !== MODES.DEMO) { this.counts.ignored++; return false; }
    if (!this.motion.command(name, now, ms)) { this.counts.invalid++; return false; }
    this.#applied(name, 'local', 'LOCAL', now);
    return true;
  }

  /**
   * Evento recibido por WSS. Devuelve { ok, name?, reason? }.
   * reason: 'tipo' | 'vehiculo' | 'codigo' | 'duplicado' | 'obsoleto' | 'demo'
   */
  wss(ev, now) {
    if (!ev || !TYPES.includes(ev.tipo)) return { ok: false, reason: 'tipo' };
    if (this.vehicleId != null && ev.id_vehiculo != null && Number(ev.id_vehiculo) !== Number(this.vehicleId)) {
      this.counts.invalid++;
      return { ok: false, reason: 'vehiculo' };
    }
    const name = ev.tipo === 'detener' ? 'DETENER' : this.nameOf(ev);
    if (!name) { this.counts.invalid++; return { ok: false, reason: 'codigo' }; }

    for (const [k, t] of this.#seen) if (now - t > DUP_WINDOW_MS) this.#seen.delete(k);
    const key = [ev.tipo, ev.id_demo ?? '', ev.orden ?? '', name, ev.origen ?? '', ev.timestamp ?? ''].join('|');
    if (this.#seen.has(key)) { this.counts.duplicate++; return { ok: false, name, reason: 'duplicado' }; }
    this.#seen.set(key, now);

    const ts = Date.parse(ev.timestamp);
    if (name !== 'DETENER' && Number.isFinite(ts) && ts < this.#lastTs) { this.counts.stale++; return { ok: false, name, reason: 'obsoleto' }; }

    if (this.mode !== MODES.REAL) {
      if (name === 'DETENER') this.motion.stop();      // un STOP real siempre detiene también la simulación
      this.counts.ignored++;
      return { ok: false, name, reason: 'demo' };
    }
    if (Number.isFinite(ts)) this.#lastTs = Math.max(this.#lastTs, ts);
    const ms = Number.isInteger(ev.duracion_ms) ? ev.duracion_ms : undefined;
    this.motion.command(name, now, ms);
    this.#applied(name, ev.origen ?? (ev.tipo === 'demo_movimiento' ? 'DEMO' : '—'), 'WSS', now);
    return { ok: true, name };
  }

  /** La conexión WSS cambió. Al perderla se detiene y la pose deja de ser confiable. */
  connection(online) {
    if (online === this.connected) return;
    this.connected = online;
    if (!online) {
      this.motion.stop();
      if (this.mode === MODES.REAL) this.poseUnknown = true;
    }
    this.#emit('connection');
  }

  /** Lo llama la vista cuando dibuja un cuadro: mide la latencia recepción -> render. */
  rendered(now) {
    if (this.#pendingRender !== null) {
      this.latencyMs = Math.max(0, now - this.#pendingRender);
      this.#pendingRender = null;
      this.#emit('latency');
    }
  }

  step(now) { return this.motion.step(now); }

  /** Reinicio VISUAL: vuelve al origen y la pose deja de estar marcada como desconocida. */
  reset() {
    this.motion.reset();
    this.poseUnknown = false;
    this.#emit('reset');
  }

  #applied(name, source, via, now) {
    this.counts.applied++;
    this.last = { name, source, via, at: now };
    this.#pendingRender = now;
    this.#emit('command');
  }

  #emit(what) { this.onChange(what, this); }
}
