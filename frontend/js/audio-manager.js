/**
 * Captura de audio reutilizable (sin DOM): getUserMedia + MediaRecorder + AnalyserNode para la onda.
 *
 *   const a = new AudioManager({ maxMs: 8000, maxBytes: 2 MB, onState, onAutoStop });
 *   await a.start();            // dentro de un clic (permiso de micrófono)
 *   const r = await a.finish(); // { blob, mime, durationMs, peakRms, silent }
 *   a.cancel();                 // descarta y libera
 *   a.waveform(buffer)          // muestras actuales para dibujar
 *
 * Siempre libera las pistas del micrófono al terminar, cancelar o fallar. No guarda el audio.
 */
export class AudioManager {
  #cfg; #stream = null; #rec = null; #chunks = []; #mime = ''; #t0 = 0;
  #ctx = null; #analyser = null; #buf = null; #timer = 0; #peak = 0; #raf = 0;
  #resolve = null; #reject = null; #cancelled = false;
  onState = () => {};
  onAutoStop = () => {};

  constructor(cfg) { this.#cfg = cfg; }

  static supported() {
    return Boolean(globalThis.isSecureContext !== false && navigator.mediaDevices?.getUserMedia && globalThis.MediaRecorder);
  }

  /** Primer MIME que el navegador sabe grabar (comprobado con isTypeSupported). */
  static pickMime(preferidos) {
    if (!globalThis.MediaRecorder?.isTypeSupported) return '';
    return preferidos.find((m) => MediaRecorder.isTypeSupported(m)) ?? '';
  }

  get recording() { return this.#rec?.state === 'recording'; }
  get elapsedMs() { return this.recording ? performance.now() - this.#t0 : 0; }
  get peakRms() { return this.#peak; }

  async start() {
    if (this.recording) return;
    if (!AudioManager.supported()) throw Object.assign(new Error('Este navegador no permite grabar audio (se necesita HTTPS y MediaRecorder)'), { kind: 'unsupported' });
    try {
      this.#stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (e) {
      const kind = e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? 'denied' : e?.name === 'NotFoundError' ? 'nodevice' : 'error';
      const msg = { denied: 'Permiso de micrófono denegado', nodevice: 'No se encontró un micrófono' }[kind] ?? `No se pudo abrir el micrófono: ${e?.message || e}`;
      throw Object.assign(new Error(msg), { kind });
    }
    this.#mime = AudioManager.pickMime(this.#cfg.MIME_PREFERIDOS);
    try {
      this.#rec = new MediaRecorder(this.#stream, this.#mime ? { mimeType: this.#mime } : undefined);
    } catch (e) {
      this.#release();
      throw Object.assign(new Error(`MediaRecorder no admite el formato: ${e?.message || e}`), { kind: 'error' });
    }
    this.#mime = (this.#rec.mimeType || this.#mime || 'audio/webm').split(';')[0];
    this.#chunks = [];
    this.#peak = 0;
    this.#cancelled = false;
    this.#rec.ondataavailable = (e) => { if (e.data?.size) this.#chunks.push(e.data); };
    this.#rec.onstop = () => this.#onStop();
    this.#rec.onerror = (e) => this.#fail(new Error(`Error de grabación: ${e?.error?.message || 'desconocido'}`));
    this.#setupAnalyser();
    this.#rec.start(250);
    this.#t0 = performance.now();
    this.#timer = setTimeout(() => { if (this.recording) { this.onAutoStop(); this.#rec.stop(); } }, this.#cfg.MAX_MS);
    this.onState('recording');
  }

  /** Termina la grabación y devuelve el audio. */
  finish() {
    return new Promise((resolve, reject) => {
      if (!this.#rec) { reject(new Error('No hay grabación')); return; }
      this.#resolve = resolve;
      this.#reject = reject;
      if (this.#rec.state === 'inactive') this.#onStop();
      else this.#rec.stop();
    });
  }

  /** Descarta la grabación en curso y libera el micrófono. */
  cancel() {
    this.#cancelled = true;
    try { if (this.#rec && this.#rec.state !== 'inactive') this.#rec.stop(); } catch { /* */ }
    this.#reject?.(Object.assign(new Error('Grabación cancelada'), { kind: 'cancelled' }));
    this.#resolve = this.#reject = null;
    this.#chunks = [];
    this.#release();
    this.onState('idle');
  }

  /** Copia en `out` (Float32Array) la forma de onda actual; devuelve false si no hay grabación. */
  waveform(out) {
    if (!this.#analyser) return false;
    this.#analyser.getFloatTimeDomainData(out);
    return true;
  }

  #setupAnalyser() {
    try {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      this.#ctx = new AC();
      const src = this.#ctx.createMediaStreamSource(this.#stream);
      this.#analyser = this.#ctx.createAnalyser();
      this.#analyser.fftSize = 1024;
      this.#buf = new Float32Array(this.#analyser.fftSize);
      src.connect(this.#analyser);
      const loop = () => {
        if (!this.#analyser) return;
        this.#analyser.getFloatTimeDomainData(this.#buf);
        let s = 0;
        for (const v of this.#buf) s += v * v;
        this.#peak = Math.max(this.#peak, Math.sqrt(s / this.#buf.length));
        this.#raf = requestAnimationFrame(loop);
      };
      loop();
    } catch { this.#analyser = null; }       // sin onda; la grabación sigue funcionando
  }

  #onStop() {
    const durationMs = Math.round(performance.now() - this.#t0);
    const chunks = this.#chunks;
    this.#chunks = [];
    this.#release();
    this.onState('idle');
    if (this.#cancelled) return;
    const blob = new Blob(chunks, { type: this.#mime });
    const out = { blob, mime: this.#mime, durationMs, peakRms: this.#peak, silent: this.#peak < this.#cfg.SILENCE_RMS };
    if (blob.size > this.#cfg.MAX_BYTES) { this.#fail(Object.assign(new Error('La grabación supera 2 MB'), { kind: 'size' })); return; }
    this.#resolve?.(out);
    this.#resolve = this.#reject = null;
    this.lastResult = out;
  }

  #fail(e) {
    this.#reject?.(e);
    this.#resolve = this.#reject = null;
    this.#release();
    this.onState('idle');
  }

  #release() {
    clearTimeout(this.#timer);
    cancelAnimationFrame(this.#raf);
    this.#stream?.getTracks().forEach((t) => t.stop());     // apaga el indicador de micrófono del navegador
    this.#stream = null;
    this.#analyser = null;
    try { this.#ctx?.close(); } catch { /* */ }
    this.#ctx = null;
  }
}
