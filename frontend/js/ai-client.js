import { CONFIG, route } from './config.js';

/**
 * Cliente del servicio auxiliar de IA (POST /voice/interpret). Sin DOM; reutilizable en CONTROL.
 * Envía FormData (el navegador pone el Content-Type multipart con su boundary: no se fija a mano).
 * Devuelve la propuesta validada por el servidor; nunca ejecuta nada.
 */
export class AiError extends Error {
  constructor(message, status = 0, kind = 'http') {
    super(message);
    this.status = status;
    this.kind = kind;            // 'http' | 'timeout' | 'network' | 'json' | 'quota'
  }
}

export class AiClient {
  #base; #getToken;

  constructor({ base = CONFIG.VOICE_BASE_URL, getToken }) {
    this.#base = base;
    this.#getToken = getToken;
  }

  async health() {
    return this.#fetch(route('VOICE_HEALTH'), { method: 'GET', timeout: 5000, auth: false });
  }

  /**
   * @param {{provider:string, vehicleId:number, audio?:{blob:Blob, mime:string, durationMs:number}, text?:string}} p
   * @returns {Promise<{valido:boolean, transcripcion:string, codigo:string|null, duracion_ms:number, motivo:string|null,
   *                    proveedor:string, modelo:string, entrada:string, latencia_ms:number, ida_vuelta_ms:number}>}
   */
  async interpret({ provider, vehicleId, audio, text }) {
    const fd = new FormData();
    fd.append('proveedor', provider);
    fd.append('id_vehiculo', String(vehicleId));
    if (audio) {
      const ext = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3' }[audio.mime] ?? 'webm';
      fd.append('audio', audio.blob, `voz.${ext}`);
      fd.append('duracion_ms', String(audio.durationMs));
    } else {
      fd.append('texto', text);
    }
    const t0 = performance.now();
    const body = await this.#fetch(route('VOICE_INTERPRET'), { method: 'POST', body: fd, timeout: CONFIG.VOICE_TIMEOUT_MS });
    // Comprobación de forma en el navegador (además de la del servidor)
    if (typeof body?.valido !== 'boolean' || typeof body.transcripcion !== 'string' || !('codigo' in body)
      || !Number.isInteger(body.duracion_ms)) {
      throw new AiError('La respuesta del servicio de IA no cumple el contrato', 502, 'json');
    }
    return { ...body, ida_vuelta_ms: Math.round(performance.now() - t0) };
  }

  async #fetch(path, { method, body, timeout, auth = true }) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const headers = { Accept: 'application/json' };
    const token = auth ? this.#getToken?.() : null;
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(this.#base + path, { method, headers, body, signal: ctrl.signal, cache: 'no-store', credentials: 'omit' });
    } catch (e) {
      throw e?.name === 'AbortError'
        ? new AiError(`La IA no respondió en ${Math.round(timeout / 1000)} s`, 0, 'timeout')
        : new AiError('Sin conexión con el servicio de IA', 0, 'network');
    } finally {
      clearTimeout(timer);
    }
    const text = await res.text().catch(() => '');
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { throw new AiError(`Respuesta no JSON del servicio de IA (HTTP ${res.status})`, res.status, 'json'); }
    }
    if (!res.ok) {
      const detail = typeof data?.detail === 'string' ? data.detail : `HTTP ${res.status}`;
      throw new AiError(detail, res.status, res.status === 429 ? 'quota' : res.status === 504 ? 'timeout' : 'http');
    }
    return data;
  }
}
