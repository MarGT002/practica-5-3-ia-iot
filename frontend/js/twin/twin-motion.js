/**
 * Cinemática del gemelo — SIN DOM, SIN red y SIN three.js (se prueba con node --test).
 *
 * Mapea cada código real del catálogo a una articulación, dirección, velocidad y duración autorizada, e integra
 * el movimiento de forma continua por delta de tiempo (no reproduce animaciones fijas por evento):
 *   - Cada orden dura duracion_ms (o la del firmware) con tope MAX_MS; DETENER libera todo al instante.
 *   - Repetir una orden reinicia su plazo. Varias salidas pueden estar activas a la vez (como en el firmware).
 *   - Orugas con cinemática diferencial: v = (vR + vL)/2 y ω = (vR − vL)/separación.
 *   - Plataforma: giro libre alrededor del eje vertical.
 *   - Brazo: CÍCLICO entre BOOM_MIN y BOOM_MAX (mecanismo de manivela del carrito real).
 *   - DEMO (código 13): reproduce la rutina interna del carrito (DEMO_SEQUENCE) y regresa a la pose original.
 * Todo es POSE ESTIMADA: el carrito no reporta posición ni ángulos.
 */
const MOVES = Object.freeze(['AVANZAR', 'RETROCEDER', 'GIRAR_IZQUIERDA', 'GIRAR_DERECHA', 'SUBIR_BRAZO', 'BAJAR_BRAZO', 'ABRIR_PALA', 'CERRAR_PALA']);
const TOGGLES = Object.freeze(['ENCENDER', 'LUCES', 'BOCINA', 'DEMO']);
export const COMMANDS = Object.freeze([...MOVES, ...TOGGLES, 'DETENER']);

const RAD = Math.PI / 180;

export class TwinMotion {
  #c;
  #until = new Map();       // nombre -> fin del pulso (ms)
  #hornUntil = 0;
  #demo = null;              // { start, plan: [{ name, from, to }], end }
  #last = null;

  constructor(motionCfg) {
    this.#c = motionCfg;
    this.state = TwinMotion.initial(motionCfg);
  }

  static initial(c) {
    const mid = (c.BOOM_MIN_DEG + c.BOOM_MAX_DEG) / 2;
    const amp = (c.BOOM_MAX_DEG - c.BOOM_MIN_DEG) / 2;
    return {
      x: 0, z: 0, heading: 0,                          // m, m, rad
      v: 0, w: 0, vL: 0, vR: 0, trackL: 0, trackR: 0,  // velocidades y recorrido de cada oruga (m)
      cabin: 0,                                         // rad
      boomPhase: Math.acos(clamp((c.BOOM_REST_DEG - mid) / amp, -1, 1)),
      boom: c.BOOM_REST_DEG * RAD, stick: c.STICK_DEG * RAD, bucket: c.BUCKET_DEG * RAD,
      lights: false, power: false, horn: false, demo: false, demoT: 0,
      active: []
    };
  }

  /** Duración autorizada de una orden (ms). */
  durationOf(name, ms) {
    const c = this.#c;
    const d = Number.isFinite(ms) && ms > 0 ? ms : (c.DEFAULT_MS_BY[name] ?? c.DEFAULT_MS);
    return Math.min(d, c.MAX_MS);
  }

  /** Aplica una orden ya validada. Devuelve true si cambió algo. */
  command(name, now, ms) {
    if (!COMMANDS.includes(name)) return false;
    if (name === 'DETENER') { this.stop(); return true; }
    const dur = this.durationOf(name, ms);
    if (MOVES.includes(name)) this.#until.set(name, now + dur);
    else if (name === 'LUCES') this.state.lights = !this.state.lights;
    else if (name === 'ENCENDER') this.state.power = !this.state.power;
    else if (name === 'BOCINA') this.#hornUntil = now + Math.max(dur, this.#c.HORN_MS);
    else if (name === 'DEMO') this.#startDemo(now);
    return true;
  }

  /** STOP: libera todas las salidas y la representación de la demo. */
  stop() {
    this.#until.clear();
    this.#demo = null;
    Object.assign(this.state, { v: 0, w: 0, vL: 0, vR: 0, active: [], demo: false, demoT: 0 });
  }

  get moving() { return this.#until.size > 0; }

  /** Integra hasta `now` (ms). El delta se acota a 100 ms para que una pausa no produzca saltos. */
  step(now) {
    const dt = this.#last === null ? 0 : clamp((now - this.#last) / 1000, 0, 0.1);
    this.#last = now;
    const c = this.#c;
    const s = this.state;
    for (const [n, t] of this.#until) if (now >= t) this.#until.delete(n);
    if (this.#demo && now >= this.#demo.end) {
      // La rutina del carrito termina donde empezó: se corrige el error de muestreo por cuadro (sin deriva)
      if (!this.#demo.mixed) Object.assign(this.state, this.#demo.pose);
      this.#demo = null;
    }
    if (this.#demo && this.#until.size) this.#demo.mixed = true;
    const demoStep = this.#demo?.plan.find((p) => now >= p.from && now < p.to)?.name ?? null;
    const on = (n) => (this.#until.has(n) || demoStep === n ? 1 : 0);

    // Orugas: velocidad de cada lado
    const vt = (c.TURN_DEG_S * RAD * c.TRACK_GAUGE_M) / 2;          // velocidad de oruga para girar sobre su eje
    const drive = (on('AVANZAR') - on('RETROCEDER')) * c.SPEED_M_S;
    const turn = (on('GIRAR_IZQUIERDA') - on('GIRAR_DERECHA')) * vt;
    s.vL = drive - turn;
    s.vR = drive + turn;
    s.v = (s.vR + s.vL) / 2;
    s.w = (s.vR - s.vL) / c.TRACK_GAUGE_M;
    s.heading = wrap(s.heading + s.w * dt);
    s.x = clamp(s.x + Math.sin(s.heading) * s.v * dt, -c.ARENA_M, c.ARENA_M);
    s.z = clamp(s.z + Math.cos(s.heading) * s.v * dt, -c.ARENA_M, c.ARENA_M);
    s.trackL += s.vL * dt;
    s.trackR += s.vR * dt;

    // Plataforma
    const cab = on('ABRIR_PALA') - on('CERRAR_PALA');
    if (cab) s.cabin = wrap(s.cabin + cab * c.CABIN_DEG_S * RAD * dt);

    // Brazo cíclico: SUBIR reduce la fase, BAJAR la aumenta
    const boom = on('SUBIR_BRAZO') - on('BAJAR_BRAZO');
    if (boom) {
      s.boomPhase = wrapPos(s.boomPhase - boom * ((2 * Math.PI) / c.BOOM_CYCLE_S) * dt);
      const mid = (c.BOOM_MIN_DEG + c.BOOM_MAX_DEG) / 2;
      const amp = (c.BOOM_MAX_DEG - c.BOOM_MIN_DEG) / 2;
      s.boom = (mid + amp * Math.cos(s.boomPhase)) * RAD;
    }

    s.horn = now < this.#hornUntil;
    s.demo = Boolean(this.#demo);
    s.demoT = s.demo ? (now - this.#demo.start) / (this.#demo.end - this.#demo.start) : 0;
    s.active = [...new Set([...this.#until.keys(), ...(demoStep ? [demoStep] : [])])];
    return s;
  }

  #startDemo(now) {
    const c = this.#c;
    let t = now;
    const plan = c.DEMO_SEQUENCE.map(([name, ms]) => {
      const p = { name, from: t, to: t + ms };
      t += ms + c.DEMO_PAUSE_MS;
      return p;
    });
    const { x, z, heading, cabin, boom, boomPhase } = this.state;
    this.#demo = { start: now, plan, end: t, mixed: this.#until.size > 0, pose: { x, z, heading, cabin, boom, boomPhase } };
  }

  /** Reinicio VISUAL (no afecta al vehículo real). */
  reset() {
    this.#until.clear();
    this.#hornUntil = 0;
    this.#demo = null;
    this.state = TwinMotion.initial(this.#c);
  }
}

function clamp(v, a, b) { return Math.min(b, Math.max(a, v)); }
function wrap(a) { const t = 2 * Math.PI; return ((a + Math.PI) % t + t) % t - Math.PI; }
function wrapPos(a) { const t = 2 * Math.PI; return ((a % t) + t) % t; }
