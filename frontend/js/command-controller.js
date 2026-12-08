/**
 * Controlador de comandos por voz — validación, arbitraje y seguridad. SIN DOM y SIN red:
 * envía a través de un adaptador (`sink.send(nombre)`), así se reutiliza en CONTROL con su propio cliente REST.
 *
 * Estados
 *   DESARMADO      en reposo (el envío real se habilita aparte con armar(); por defecto modo local)
 *   GRABANDO       capturando audio
 *   INTERPRETANDO  esperando la propuesta de la IA
 *   PROPUESTA      hay una propuesta válida y vigente esperando confirmación explícita
 *   CONFIRMADO     la orden confirmada se envió (o se simuló) y su pulso está activo
 *   ERROR          fallo de IA/WSS/REST: se invalidó todo y se desarmó; rearme manual
 *
 * Reglas
 *   - La IA solo PROPONE. Cada propuesta se vuelve a validar aquí (catálogo real, duración 500–1000 ms) y caduca.
 *   - Cada propuesta necesita su propia confirmación; confirmar una propuesta vieja o cancelada no hace nada.
 *   - Una sola orden por confirmación; un solo movimiento activo. Los movimientos son pulsos: comando y DETENER
 *     al cumplirse duracion_ms. Las funciones (luces, bocina…) no llevan DETENER automático.
 *   - DETENER es directo, sin IA; invalida todo, ignora respuestas tardías y no reanuda nada.
 *   - Un «detente» dicho por voz se ejecuta sin esperar confirmación (detener nunca es peligroso).
 *   - Aceptado por HTTP ≠ ejecutado físicamente.
 */
export const STATES = Object.freeze({
  DESARMADO: 'DESARMADO', GRABANDO: 'GRABANDO', INTERPRETANDO: 'INTERPRETANDO',
  PROPUESTA: 'PROPUESTA', CONFIRMADO: 'CONFIRMADO', ERROR: 'ERROR'
});

export class CommandController {
  #cfg; #stop; #sink; #now; #emit;
  #state = STATES.DESARMADO;
  #armed = false;
  #catalog = null;
  #proposal = null;           // { id, codigo, duracion_ms, transcripcion, expires }
  #pulse = null;              // { codigo, until }
  #gen = 0;
  #seq = 0;
  #pid = 0;

  /**
   * @param {object} o
   * @param {object} o.control  CONFIG.CONTROL
   * @param {string} o.stop     CONFIG.STOP_COMMAND
   * @param {{send:(name:string, opts?:object)=>Promise<{status:number, body:any}>}} o.sink
   */
  constructor({ control, stop, sink, now = () => performance.now(), onEvent = () => {} }) {
    this.#cfg = control;
    this.#stop = stop;
    this.#sink = sink;
    this.#now = now;
    this.#emit = onEvent;
  }

  get state() { return this.#state; }
  get armed() { return this.#armed; }
  get proposal() { return this.#proposal ? { ...this.#proposal } : null; }
  get pulse() { return this.#pulse ? { ...this.#pulse } : null; }

  setCatalog(names) { this.#catalog = names ? new Set(names) : null; }

  // ---------------------------------------------------------------- modo
  armar() {
    if (this.#state === STATES.ERROR) this.#set(STATES.DESARMADO);
    this.#invalidate('cambio a envío real');
    this.#armed = true;
    if (this.#state === STATES.PROPUESTA) this.#set(STATES.DESARMADO);
    this.#emit('armed', { armed: true, reason: 'Envío real habilitado: cada propuesta necesita tu confirmación' });
  }

  desarmar(reason = 'Modo local') {
    const was = this.#armed;
    this.#armed = false;
    this.#invalidate(reason);
    if (this.#pulse) this.#sendStop(`desarme: ${reason}`, was);
    if (this.#state !== STATES.ERROR) this.#set(STATES.DESARMADO);
    this.#emit('armed', { armed: false, reason });
  }

  // ---------------------------------------------------------------- flujo de voz
  grabando() { this.#invalidate('nueva grabación'); this.#set(STATES.GRABANDO); }
  interpretando() { this.#set(STATES.INTERPRETANDO); }
  cancelar(reason = 'Cancelado') { this.#invalidate(reason); if (!this.#pulse) this.#set(STATES.DESARMADO); else this.#set(STATES.CONFIRMADO); }

  /**
   * Propuesta recibida de la IA. Se valida de nuevo, sin confiar en el modelo.
   * @returns {{ok:boolean, motivo?:string, proposal?:object}}
   */
  propuesta(p) {
    const motivo = this.#check(p);
    if (motivo) {
      this.#proposal = null;
      this.#set(this.#pulse ? STATES.CONFIRMADO : STATES.DESARMADO);
      this.#emit('rejected', { motivo, transcripcion: typeof p?.transcripcion === 'string' ? p.transcripcion : '' });
      return { ok: false, motivo };
    }
    const codigo = p.codigo;
    if (codigo === this.#stop) {                        // «detente» por voz: inmediato, sin confirmación
      this.detener('DETENER dicho por voz', { disarm: false });
      return { ok: true, proposal: null };
    }
    this.#proposal = { id: ++this.#pid, codigo, duracion_ms: p.duracion_ms, transcripcion: p.transcripcion,
      expires: this.#now() + this.#cfg.PROPOSAL_TTL_MS };
    this.#set(STATES.PROPUESTA);
    this.#emit('proposal', { ...this.#proposal });
    return { ok: true, proposal: { ...this.#proposal } };
  }

  /** Confirmación explícita de UNA propuesta vigente (por id). */
  confirmar(id) {
    const p = this.#proposal;
    if (!p || p.id !== id) { this.#emit('log', { level: 'warn', msg: 'No hay una propuesta vigente para confirmar' }); return false; }
    if (this.#now() > p.expires) { this.#invalidate('la propuesta caducó'); this.#set(STATES.DESARMADO); return false; }
    this.#proposal = null;
    if (this.#pulse) this.#sendStop(`cambio a ${p.codigo}`, this.#armed);   // un solo movimiento activo
    const toggle = this.#cfg.TOGGLES.includes(p.codigo);
    this.#pulse = toggle ? null : { codigo: p.codigo, until: this.#now() + p.duracion_ms };
    this.#set(toggle ? STATES.DESARMADO : STATES.CONFIRMADO);
    this.#dispatch(p.codigo, `voz: «${p.transcripcion}»`);
    return true;
  }

  /** DETENER directo, sin IA. Por defecto deshabilita el envío (rearme manual). */
  detener(reason = 'DETENER', { disarm = true } = {}) {
    this.#invalidate(reason);
    this.#sendStop(reason, this.#armed);
    if (disarm && this.#armed) { this.#armed = false; this.#emit('armed', { armed: false, reason: `${reason}: envío deshabilitado, rearma manualmente` }); }
    if (this.#state !== STATES.ERROR) this.#set(STATES.DESARMADO);
  }

  /** Fallo de IA, WSS, REST, 429, timeout o JSON inválido: invalida, desarma y (si se puede) envía DETENER. */
  fault(reason, { tryStop = true } = {}) {
    const wasArmed = this.#armed;
    this.#invalidate(reason);
    this.#armed = false;
    this.#gen++;
    const active = Boolean(this.#pulse);
    this.#pulse = null;
    this.#set(STATES.ERROR, reason);
    if (wasArmed) this.#emit('armed', { armed: false, reason });
    if (wasArmed && tryStop) this.#dispatchRaw(this.#stop, `seguridad tras fallo${active ? ' (había movimiento)' : ''}`, true);
  }

  /** Página oculta o cambio de modo: cancela propuestas y detiene el pulso. */
  suspender(reason) {
    this.#invalidate(reason);
    if (this.#pulse) this.#sendStop(reason, this.#armed);
    if (this.#state !== STATES.ERROR) this.#set(STATES.DESARMADO);
  }

  /** Caducidad de propuestas y fin de pulsos. Llamar cada ~100 ms. */
  tick(now = this.#now()) {
    if (this.#proposal && now > this.#proposal.expires) {
      this.#invalidate('la propuesta caducó sin confirmación');
      if (this.#state === STATES.PROPUESTA) this.#set(STATES.DESARMADO);
    }
    if (this.#pulse && now >= this.#pulse.until) {
      this.#sendStop(`fin del pulso de ${this.#pulse.codigo}`, this.#armed);
      if (this.#state === STATES.CONFIRMADO) this.#set(STATES.DESARMADO);
    }
  }

  // ---------------------------------------------------------------- internos
  #check(p) {
    if (!p || typeof p !== 'object') return 'respuesta vacía';
    if (p.valido !== true) return p.motivo || 'la IA no reconoció una orden válida';
    if (typeof p.codigo !== 'string' || !p.codigo) return 'sin código';
    if (this.#catalog && !this.#catalog.has(p.codigo)) return `código «${p.codigo}» fuera del catálogo`;
    if (!Number.isInteger(p.duracion_ms) || p.duracion_ms < this.#cfg.DURATION_MIN_MS || p.duracion_ms > this.#cfg.DURATION_MAX_MS) {
      return `duración ${p.duracion_ms} ms fuera de ${this.#cfg.DURATION_MIN_MS}–${this.#cfg.DURATION_MAX_MS} ms`;
    }
    return null;
  }

  #invalidate(reason) {
    if (!this.#proposal) return;
    const p = this.#proposal;
    this.#proposal = null;
    this.#emit('invalidated', { id: p.id, codigo: p.codigo, reason });
  }

  #sendStop(reason, real) {
    this.#gen++;
    this.#pulse = null;
    this.#dispatchRaw(this.#stop, reason, real);
  }

  #dispatch(name, why) { this.#dispatchRaw(name, why, this.#armed); }

  #dispatchRaw(name, why, real) {
    const seq = ++this.#seq;
    const gen = this.#gen;
    if (!real) {
      this.#emit('request', { seq, name, why, simulated: true });
      this.#emit('response', { seq, name, simulated: true, ok: true, status: null, ms: 0 });
      return;
    }
    const isStop = name === this.#stop;
    const t0 = this.#now();
    this.#emit('request', { seq, name, why, simulated: false });
    this.#sink.send(name, { keepalive: isStop }).then((r) => {
      const ok = r.status >= 200 && r.status < 300;
      const late = gen !== this.#gen && !isStop;
      this.#emit('response', { seq, name, status: r.status, ok, late, body: r.body, ms: Math.round(this.#now() - t0) });
      if (!ok && !late) this.fault(`HTTP ${r.status} en ${name}`, { tryStop: !isStop });
    }, (e) => {
      const late = gen !== this.#gen && !isStop;
      const status = Number.isInteger(e?.status) ? e.status : 0;
      this.#emit('response', { seq, name, status, ok: false, late, error: e?.message || String(e), ms: Math.round(this.#now() - t0) });
      if (!late) this.fault(`${status ? `HTTP ${status} en ` : ''}${name}: ${e?.message || 'sin respuesta'}`, { tryStop: !isStop && status !== 0 });
    });
  }

  #set(s, reason = '') {
    if (s === this.#state && !reason) return;
    const prev = this.#state;
    this.#state = s;
    this.#emit('state', { state: s, prev, reason, armed: this.#armed });
  }
}
