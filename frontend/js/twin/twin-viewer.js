import { TWIN_CONFIG } from './twin-config.js';
import { TwinSync, MODES } from './twin-sync.js';

/**
 * Visor del gemelo digital: arma el panel (escena, herramientas, indicadores) dentro de un contenedor y conecta
 * TwinSync (estado) con ExcavatorModel (three.js). three.js y el GLB se cargan aquí de forma diferida, así que
 * la página sigue funcionando aunque el modelo tarde o falle.
 *
 *   const twin = mountTwin(document.getElementById('twin'), { mode: 'DEMO', onStop: () => ... });
 *   twin.local('AVANZAR')            // DEMO: orden simulada
 *   twin.wss(evento)                 // REAL: evento recibido por WSS
 *   twin.connection(true|false)      // estado del WSS
 *   twin.setMode('REAL'); twin.setVehicle(id);
 */
export { MODES };
const L = TWIN_CONFIG.LABELS;
const MODEL_URL = new URL(`../../models/${TWIN_CONFIG.MODEL_FILE}`, import.meta.url).href;

export function mountTwin(container, opts = {}) {
  return new TwinViewer(container, opts);
}

class TwinViewer {
  #el; #ui = {}; #three = null; #model = null; #raf = 0; #visible = true; #lastFrame = null;
  #frames = 0; #fpsT = 0; #rings = []; #trail = null; #trailPts = null; #trailN = 0; #lastTrail = null;
  #obs = null; #themeObs = null; #disposed = false; #opts;

  constructor(container, opts) {
    this.#el = container;
    this.#opts = opts;
    this.sync = new TwinSync(TWIN_CONFIG, { mode: opts.mode ?? MODES.DEMO, vehicleId: opts.vehicleId ?? null });
    this.sync.onChange = (what) => this.#paintInfo(what);
    this.follow = opts.follow ?? true;
    this.#build();
    this.#paintInfo('init');
    this.#load();
  }

  // ---------------------------------------------------------------- API pública
  local(name, ms) { return this.sync.local(name, performance.now(), ms); }
  wss(ev) { return this.sync.wss(ev, performance.now()); }
  connection(online) { this.sync.connection(online); }
  setMode(mode) { this.sync.setMode(mode); }
  setVehicle(id) { this.sync.setVehicle(id); this.clearTrail(); this.resetView(); }
  stop() { this.sync.motion.stop(); this.#paintInfo('stop'); }
  resetPose() { this.sync.reset(); this.clearTrail(); this.resetView(); }

  resetView() {
    if (!this.#three) return;
    const { camera, controls } = this.#three;
    const s = this.sync.state;
    controls.target.set(s.x, 0.03, s.z + 0.02);
    if (camera.aspect > 2.6) {                                                             // franja muy ancha y baja (teléfono)
      controls.target.set(s.x - 0.02, 0.05, s.z + 0.02);
      camera.position.set(s.x + 0.11, 0.07, s.z + 0.16);
    }
    else {
      const k = camera.aspect > 1.8 ? 1.35 : 1;          // panel ancho y bajo: un poco más lejos para que quepa el brazo
      camera.position.set(s.x + 0.15 * k, 0.1 * k, s.z + 0.15 * k);
    }
    controls.update();
  }

  clearTrail() {
    this.#trailN = 0;
    this.#lastTrail = null;
    this.#trail?.geometry.setDrawRange(0, 0);
  }

  dispose() {
    this.#disposed = true;
    cancelAnimationFrame(this.#raf);
    this.#obs?.disconnect();
    this.#themeObs?.disconnect();
    this.#three?.ro.disconnect();
    this.#three?.controls.dispose();
    this.#three?.renderer.dispose();
  }

  // ---------------------------------------------------------------- DOM
  #build() {
    const h = (tag, cls, attrs = {}, ...kids) => {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
      e.append(...kids);
      return e;
    };
    const btn = (id, icon, label) => h('button', 'twin-btn', { type: 'button', 'data-act': id, title: label, 'aria-label': label }, h('i', `bi bi-${icon}`, { 'aria-hidden': 'true' }));
    const ui = this.#ui;
    ui.stage = h('div', 'twin-stage', { role: 'img', 'aria-label': 'Gemelo digital 3D de la excavadora 970' });
    ui.loading = h('div', 'twin-loading', { 'aria-live': 'polite' }, 'Cargando modelo 3D…');
    ui.mode = h('span', 'twin-tag twin-mode');
    ui.pose = h('span', 'twin-tag twin-pose');
    ui.active = h('span', 'twin-active');
    ui.hud = h('div', 'twin-hud', {}, ui.mode, ui.pose, ui.active);
    const tools = [btn('follow', 'crosshair', 'Seguir al vehículo'), btn('center', 'camera', 'Restablecer vista'),
      btn('origin', 'arrow-counterclockwise', 'Volver el modelo al origen (no mueve el vehículo real)'),
      btn('full', 'arrows-fullscreen', 'Pantalla completa')];
    if (this.#opts.onStop) tools.push(h('button', 'twin-btn twin-stop', { type: 'button', 'data-act': 'stop', title: 'DETENER', 'aria-label': 'DETENER' }, h('i', 'bi bi-stop-circle-fill', { 'aria-hidden': 'true' }), h('span', '', {}, 'STOP')));
    ui.tools = h('div', 'twin-tools', { role: 'toolbar', 'aria-label': 'Vista 3D' }, ...tools);
    ui.foot = h('p', 'twin-foot', { 'aria-live': 'polite' });
    this.#el.classList.add('twin-panel');
    this.#el.replaceChildren(ui.stage, ui.hud, ui.tools, ui.loading, ui.foot);
    ui.tools.querySelector('[data-act="follow"]').setAttribute('aria-pressed', String(this.follow));
    ui.tools.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'follow') { this.follow = !this.follow; b.setAttribute('aria-pressed', String(this.follow)); }
      else if (act === 'center') this.resetView();
      else if (act === 'origin') this.resetPose();
      else if (act === 'full') this.#fullscreen();
      else if (act === 'stop') this.#opts.onStop?.();
    });
    const full = ui.tools.querySelector('[data-act="full"]');
    if (!document.fullscreenEnabled) full.hidden = true;
  }

  #fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else this.#el.requestFullscreen?.().catch(() => {});
  }

  #paintInfo(what) {
    const ui = this.#ui;
    const s = this.sync;
    if (['init', 'mode', 'connection', 'reset', 'vehicle'].includes(what)) {
      ui.mode.dataset.m = s.mode;
      ui.mode.textContent = s.mode === MODES.REAL ? (s.connected ? 'REAL · WSS' : 'REAL · sin WSS') : 'DEMO · local';
      ui.pose.dataset.s = s.poseUnknown ? 'unknown' : 'est';
      ui.pose.textContent = s.poseUnknown ? 'Pose desconocida' : 'Pose estimada';
      ui.pose.title = s.poseUnknown
        ? 'Se perdió la conexión: no se sabe dónde quedó el vehículo real. Usa «Volver al origen» tras colocarlo.'
        : 'Sin sensores: la pose se calcula con las órdenes recibidas, no se mide';
    }
    const last = s.last ? `${L[s.last.name] ?? s.last.name} · ${s.last.via === 'WSS' ? `WSS ${s.last.source}` : 'local'}` : '—';
    const lat = s.latencyMs === null ? '' : ` · render ${Math.round(s.latencyMs)} ms`;
    const fps = this.fps ? ` · ${this.fps} FPS` : '';
    ui.foot.textContent = `Último: ${last}${lat}${fps}`;
  }

  // ---------------------------------------------------------------- three.js
  async #load() {
    try {
      const [T, M] = await Promise.all([import('../vendor/three-bundle.min.js'), import('./twin-model.js')]);
      if (this.#disposed) return;
      const c = document.createElement('canvas');
      if (!(c.getContext('webgl2') || c.getContext('webgl'))) throw new Error('este navegador no tiene WebGL');
      this.#initScene(T);
      this.#model = await M.loadExcavator(MODEL_URL, (p) => { this.#ui.loading.textContent = `Cargando modelo 3D… ${Math.round(p * 100)} %`; });
      if (this.#disposed) return;
      this.#three.scene.add(this.#model.scene);
      this.#ui.loading.hidden = true;
      this.resetView();
      this.#obs = new IntersectionObserver(([e]) => { this.#visible = e.isIntersecting; if (this.#visible) this.#loop(); }, { threshold: 0 });
      this.#obs.observe(this.#el);
      this.#loop();
    } catch (e) {
      this.#ui.loading.textContent = `No se pudo cargar el modelo 3D: ${e.message}`;
      this.#ui.loading.dataset.err = 'true';
      console.error(e);
    }
  }

  #initScene(T) {
    const renderer = new T.WebGLRenderer({ antialias: true, powerPreference: 'low-power' });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.outputColorSpace = T.SRGBColorSpace;
    renderer.toneMapping = T.ACESFilmicToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = T.PCFSoftShadowMap;
    this.#ui.stage.append(renderer.domElement);

    const scene = new T.Scene();
    const camera = new T.PerspectiveCamera(40, 1, 0.005, 20);
    const controls = new T.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.minDistance = 0.08;
    controls.maxDistance = 2;
    controls.maxPolarAngle = Math.PI * 0.49;

    scene.add(new T.HemisphereLight(0xe8f0ff, 0x4a4234, 1.3));
    const sun = new T.DirectionalLight(0xffffff, 2.4);
    sun.position.set(0.6, 1.2, 0.4);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    Object.assign(sun.shadow.camera, { left: -0.35, right: 0.35, top: 0.35, bottom: -0.35, near: 0.1, far: 3 });
    sun.shadow.bias = -0.0005;
    scene.add(sun, sun.target);

    const ground = new T.Mesh(new T.PlaneGeometry(4, 4), new T.MeshStandardMaterial({ color: 0xbdb5a6, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    const grid = new T.GridHelper(1.2, 24, 0x000000, 0x000000);        // cuadros de 5 cm
    grid.material.transparent = true;
    grid.material.opacity = 0.14;
    grid.position.y = 0.0002;
    scene.add(grid);
    const origin = new T.Mesh(new T.TorusGeometry(0.03, 0.0015, 8, 40), new T.MeshBasicMaterial({ color: 0x3b82f6 }));
    origin.rotation.x = -Math.PI / 2;
    origin.position.y = 0.0005;
    scene.add(origin);

    this.#trailPts = new Float32Array(800 * 3);
    const tg = new T.BufferGeometry();
    tg.setAttribute('position', new T.BufferAttribute(this.#trailPts, 3));
    tg.setDrawRange(0, 0);
    this.#trail = new T.Line(tg, new T.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.8 }));
    this.#trail.frustumCulled = false;
    scene.add(this.#trail);

    const ro = new ResizeObserver(() => this.#resize());
    ro.observe(this.#ui.stage);
    this.#three = { T, renderer, scene, camera, controls, sun, ground, ro };
    this.#resize();
    this.#applyTheme();
    this.#themeObs = new MutationObserver(() => this.#applyTheme());
    this.#themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  #applyTheme() {
    const light = document.documentElement.dataset.theme === 'light';
    this.#three.scene.background = new this.#three.T.Color(light ? 0xe4eaf2 : 0x111827);
    this.#three.ground.material.color.set(light ? 0xd6cfbf : 0x6b6457);
  }

  #resize() {
    const { renderer, camera } = this.#three;
    const wide = camera.aspect > 2.6;
    const w = Math.max(1, this.#ui.stage.clientWidth);
    const h = Math.max(1, this.#ui.stage.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (this.#model && wide !== camera.aspect > 2.6) this.resetView();   // cambió de franja a panel normal (o al revés)
  }

  /** Un solo bucle requestAnimationFrame; se pausa cuando el panel no está a la vista. */
  #loop() {
    if (this.#raf || this.#disposed) return;
    const tick = (now) => {
      this.#raf = 0;
      if (!this.#visible || this.#disposed) { this.#lastFrame = null; return; }
      this.#frame(now);
      this.#raf = requestAnimationFrame(tick);
    };
    this.#raf = requestAnimationFrame(tick);
  }

  #frame(now) {
    const s = this.sync.step(now);
    const dt = this.#lastFrame === null ? 0 : Math.min(0.1, (now - this.#lastFrame) / 1000);
    this.#lastFrame = now;
    this.#model.setPose(s, now);
    this.#horn(s, dt);
    if (!this.#lastTrail || Math.hypot(s.x - this.#lastTrail.x, s.z - this.#lastTrail.z) > 0.003) this.#addTrail(s.x, s.z);
    const { camera, controls, renderer, scene, sun } = this.#three;
    if (this.follow) {
      const dx = s.x - controls.target.x;
      const dz = s.z - controls.target.z + 0.02;
      if (Math.abs(dx) > 1e-6 || Math.abs(dz) > 1e-6) {
        controls.target.x += dx; controls.target.z += dz;
        camera.position.x += dx; camera.position.z += dz;
      }
    }
    sun.position.set(s.x + 0.6, 1.2, s.z + 0.4);
    sun.target.position.set(s.x, 0, s.z);
    controls.update();
    renderer.render(scene, camera);
    this.sync.rendered(performance.now());
    this.#frames++;
    if (now - this.#fpsT > 1000) {
      this.fps = Math.round((this.#frames * 1000) / (now - this.#fpsT || 1000));
      this.#frames = 0;
      this.#fpsT = now;
      this.#paintInfo('fps');
    }
    const act = [s.demo && 'Demo', ...s.active.map((n) => L[n] ?? n), s.horn && 'Bocina', s.lights && 'Luces', s.power && 'Motor'].filter(Boolean).join(' · ');
    if (this.#ui.active.textContent !== act) this.#ui.active.textContent = act;
  }

  #horn(s, dt) {
    const { T, scene } = this.#three;
    const lastRing = this.#rings[this.#rings.length - 1];
    if (s.horn && (!lastRing || lastRing.userData.t > 0.25)) {
      const m = new T.Mesh(new T.TorusGeometry(0.012, 0.0008, 8, 40), new T.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.9 }));
      m.rotation.x = -Math.PI / 2;
      m.userData.t = 0;
      m.position.set(s.x, 0.075, s.z);
      scene.add(m);
      this.#rings.push(m);
    }
    for (const r of this.#rings) {
      r.userData.t += dt;
      r.scale.setScalar(1 + r.userData.t * 5);
      r.material.opacity = Math.max(0, 0.9 - r.userData.t * 1.2);
    }
    while (this.#rings.length && this.#rings[0].userData.t > 0.8) {
      const r = this.#rings.shift();
      scene.remove(r);
      r.geometry.dispose();
      r.material.dispose();
    }
  }

  #addTrail(x, z) {
    if (this.#trailN >= 800) { this.#trailPts.copyWithin(0, 3); this.#trailN = 799; }
    this.#trailPts.set([x, 0.0006, z], this.#trailN * 3);
    this.#trailN++;
    this.#lastTrail = { x, z };
    this.#trail.geometry.setDrawRange(0, this.#trailN);
    this.#trail.geometry.attributes.position.needsUpdate = true;
  }
}
