import { CONFIG, route } from './config.js';
import { integrated, sharedToken, clearShared } from './site-session.js';

/**
 * Cliente REST centralizado (Fetch + async/await).
 *  - Timeout con AbortController. Abortar NO garantiza que el servidor no haya ejecutado la orden.
 *  - Errores uniformes (ApiError con status), JSON inválido detectado, sin datos remotos en HTML.
 *  - GET solo consulta; la escritura usa POST con el JSON documentado.
 *  - El token de sesión se guarda en sessionStorage (se borra al cerrar la pestaña); nunca en el código.
 */
export class ApiError extends Error {
  constructor(message, status = 0, kind = 'http', body = null) {
    super(message);
    this.status = status;
    this.kind = kind;     // http | timeout | network | json
    this.body = body;
  }
}

const TOKEN_KEY = CONFIG.TOKEN_KEY;

export class ApiClient {
  #token = null;
  user = null;

  constructor(base = CONFIG.API_BASE_URL) {
    this.base = base;
    if (integrated) {                       // sitio propio: sesión compartida con CONTROL
      this.#token = sharedToken();
      return;
    }
    try {
      const s = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null');
      if (s?.token) { this.#token = s.token; this.user = s.user; }
    } catch { /* sin almacenamiento */ }
  }

  get token() { return this.#token; }
  get loggedIn() { return Boolean(this.#token); }

  /** Petición genérica. Devuelve { status, body } (body ya parseado) o lanza ApiError. */
  async request(path, { method = 'GET', body, auth = true, timeout = CONFIG.TIMEOUT_MS, keepalive = false } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && this.#token) headers.Authorization = `Bearer ${this.#token}`;
    let res;
    try {
      res = await fetch(this.base + path, {
        method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal, cache: 'no-store', keepalive, credentials: 'omit'
      });
    } catch (e) {
      throw e?.name === 'AbortError'
        ? new ApiError(`Tiempo de espera agotado (${timeout} ms). El servidor pudo haber recibido la orden.`, 0, 'timeout')
        : new ApiError('Sin conexión con la API', 0, 'network');
    } finally {
      clearTimeout(timer);
    }
    let data = null;
    const text = await res.text().catch(() => '');
    if (text) {
      try { data = JSON.parse(text); } catch { throw new ApiError(`Respuesta no JSON (HTTP ${res.status})`, res.status, 'json'); }
    }
    if (res.status === 401 && auth) {
      this.#clear();
      this.onExpired?.();
    }
    if (!res.ok) {
      const detail = typeof data?.detail === 'string' ? data.detail : Array.isArray(data?.detail) ? 'Datos inválidos' : `HTTP ${res.status}`;
      throw new ApiError(detail, res.status, 'http', data);
    }
    return { status: res.status, body: data };
  }

  // ---------------------------------------------------------------- sesión
  async login(email, password) {
    const { body } = await this.request(route('LOGIN'), { method: 'POST', body: { email: email.trim(), password }, auth: false });
    if (!body?.token || !body?.usuario) throw new ApiError('Respuesta de inicio de sesión inválida', 200, 'json');
    this.#token = body.token;
    this.user = { tipo: String(body.usuario.tipo), nombre: String(body.usuario.nombre ?? ''), email: String(body.usuario.email ?? '') };
    try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token: this.#token, user: this.user })); } catch { /* */ }
    return this.user;
  }

  async logout() {
    try { await this.request(route('LOGOUT'), { method: 'POST' }); } catch { /* el token ya pudo expirar */ }
    this.#clear();
  }

  #clear() {
    this.#token = null;
    this.user = null;
    if (integrated) clearShared();          // cerrar sesión aquí la cierra en todo el sitio
    try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* */ }
  }

  /** Perfil de la sesión actual (sesión compartida): {tipo, nombre, email}. */
  async me() {
    const { body } = await this.request(route('ME'));
    if (!body?.tipo) throw new ApiError('Perfil inválido', 200, 'json');
    this.user = { tipo: String(body.tipo), nombre: String(body.nombre ?? ''), email: String(body.email ?? '') };
    return this.user;
  }

  /** Invitado: reserva vigente {id_vehiculo, segundos_restantes, comandos_permitidos}. */
  async reserva() {
    const { body } = await this.request(route('RESERVA'));
    return { id: toId(body?.id_vehiculo), segundos: Number(body?.segundos_restantes) || 0,
      permitidos: Array.isArray(body?.comandos_permitidos) ? body.comandos_permitidos.map((n) => String(n).toUpperCase()) : null };
  }

  // ---------------------------------------------------------------- consultas (GET)
  health() { return this.request(route('HEALTH'), { auth: false, timeout: 5000 }); }
  healthDb() { return this.request(route('HEALTH_DB'), { auth: false, timeout: 8000 }); }

  /** Unidades que la sesión puede ver: Admin = inventario; Usuario = sus unidades. */
  async unidades() {
    const path = this.user?.tipo === 'ADMIN' ? route('UNIDADES_ADMIN') : route('MIS_VEHICULOS');
    const { body } = await this.request(path);
    if (!Array.isArray(body)) throw new ApiError('Lista de unidades inválida', 200, 'json');
    return body.map((u) => ({
      id: toId(u.id_vehiculo),
      codigo: String(u.codigo_unidad ?? '').slice(0, 40),
      nombre: String(u.nombre ?? '').slice(0, 100),
      modelo: String(u.modelo_nombre ?? u.modelo ?? '').slice(0, 100),
      estado: String(u.estado_comercial ?? '').slice(0, 20),
      activo: u.activo === undefined ? true : Boolean(u.activo),
      dispositivo: Boolean(u.dispositivo_en_linea)
    })).filter((u) => u.id);
  }

  async vehiculo(id) {
    // GET /vehiculos/{id} -> { vehiculo:{id_vehiculo, nombre…}, comandos, estado, demos, unidad:{codigo_unidad…}, dispositivo_en_linea }
    const { body } = await this.request(route('VEHICULO', { id: toId(id, true) }));
    const v = body?.vehiculo;
    if (!v || toId(v.id_vehiculo) !== Number(id)) throw new ApiError('Detalle de vehículo inválido', 200, 'json');
    return {
      id: toId(v.id_vehiculo),
      nombre: String(v.nombre ?? '').slice(0, 100),
      codigo: String(body.unidad?.codigo_unidad ?? '').slice(0, 40),
      dispositivo: Boolean(body.dispositivo_en_linea)
    };
  }

  /** Catálogo real: [{id, nombre, codigo, activo}] validado. */
  async comandos(id) {
    const { body } = await this.request(route('COMANDOS', { id: toId(id, true) }));
    if (!Array.isArray(body)) throw new ApiError('Catálogo inválido', 200, 'json');
    return body.map((c) => ({
      id: toId(c.id_comando),
      nombre: String(c.nombre ?? '').toUpperCase().slice(0, 40),
      codigo: c.codigo ?? null,
      activo: c.activo === undefined ? true : Boolean(c.activo)
    })).filter((c) => c.id && /^[A-Z0-9_]+$/.test(c.nombre));
  }

  // ---------------------------------------------------------------- escritura (POST)
  /** POST /vehiculos/{id}/movimientos {"id_comando", "origen"} -> 201 {mensaje, comando, codigo, origen} */
  movimiento(idVehiculo, idComando, { keepalive = false } = {}) {
    return this.request(route('MOVIMIENTO', { id: toId(idVehiculo, true) }), {
      method: 'POST', keepalive, body: { id_comando: toId(idComando, true), origen: CONFIG.ORIGEN }
    });
  }
}

function toId(v, strict = false) {
  const n = Number(v);
  if (Number.isInteger(n) && n > 0) return n;
  if (strict) throw new ApiError('Identificador inválido', 0, 'validation');
  return null;
}
