import { CONFIG } from './config.js';
import { AudioManager } from './audio-manager.js';
import { AiClient } from './ai-client.js';
import { CommandController, STATES } from './command-controller.js';
import { ApiClient } from './api-client.js';
import { RestCommandAdapter } from './command-adapter.js';
import { WsClient } from './ws-client.js';
import * as ui from './ui.js';
import { initTheme } from './theme.js';
import { integrated, goLogin, pickUnit, savePreferredUnit, onSharedLogout } from './site-session.js';

import { mountTwin, MODES } from './twin/twin-viewer.js';

let twin = null;   // gemelo digital 3D (práctica 5.4): DEMO = órdenes simuladas, REAL = eventos WSS
/**
 * Orquestación: micrófono → servicio de IA (propone) → controlador (valida y pide confirmación) → REST → WSS.
 * Las reglas viven en el controlador (sin DOM); aquí solo se conectan las piezas.
 */
const $ = (id) => document.getElementById(id);
const PROVIDER_KEY = 'iot53.proveedor';

// Frases de ejemplo por comando del catálogo (la tabla solo muestra las que existen en la unidad)
const FRASES = [
  ['avanza', 'AVANZAR'], ['retrocede / reversa', 'RETROCEDER'],
  ['gira a la izquierda', 'GIRAR_IZQUIERDA'], ['gira a la derecha', 'GIRAR_DERECHA'],
  ['gira la cabina a la izquierda', 'ABRIR_PALA'], ['gira la cabina a la derecha', 'CERRAR_PALA'],
  ['sube el brazo', 'SUBIR_BRAZO'], ['baja el brazo', 'BAJAR_BRAZO'],
  ['prende las luces', 'LUCES'], ['toca la bocina / pita', 'BOCINA'],
  ['enciende el motor', 'ENCENDER'], ['modo demostración', 'DEMO'],
  ['detente / alto', 'DETENER']
];
const NOMBRE = { ABRIR_PALA: 'Cabina izquierda', CERRAR_PALA: 'Cabina derecha' };
const label = (c) => (NOMBRE[c] ? `${NOMBRE[c]} (${c})` : c);

// ---------------------------------------------------------------- estado de la página
const api = new ApiClient();
const adapter = new RestCommandAdapter(api);
const ai = new AiClient({ getToken: () => api.token });
const audio = new AudioManager(CONFIG.AUDIO);
const ws = new WsClient({ onStatus: onWsStatus, onMessage: onWsMessage, onLog: (l, m) => ui.log(l === 'info' ? 'ws' : l, m) });
const controller = new CommandController({ control: CONFIG.CONTROL, stop: CONFIG.STOP_COMMAND, sink: adapter, onEvent: onControllerEvent });

let unit = null;
let catalogNames = null;
let apiOk = null;
let aiHealth = null;
let espOnline = false;
let guestAllowed = null;
let busy = false;             // grabando o interpretando
let interpretGen = 0;         // respuestas tardías de la IA se ignoran
const pendingEvents = [];
const earlyEvents = [];
const waveBuf = new Float32Array(1024);

api.onExpired = () => {
  controller.fault('La sesión expiró (401)', { tryStop: false });
  ws.disconnect();
  if (integrated) { goLogin(); return; }
  showLogin('Tu sesión expiró. Inicia sesión de nuevo.');
};
onSharedLogout(() => { controller.fault('Sesión cerrada en otra pestaña', { tryStop: false }); ws.disconnect(); goLogin(); });

// ---------------------------------------------------------------- arranque
initTheme();
twin = mountTwin(document.getElementById('twin'), { mode: MODES.DEMO, onStop: () => document.getElementById('btn-stop').click() });
ui.initTabs();
ui.initUserMenu();
fillProviders();
renderPhrases();
ui.modeBadge(controller.state, controller.armed);
ui.log('info', `Voz IoT listo. API: ${CONFIG.API_BASE_URL} · IA: ${CONFIG.VOICE_BASE_URL}/voice`);
ui.log('info', 'Modo local por defecto: las órdenes confirmadas solo se simulan hasta que habilites «Envío real».');
if (!AudioManager.supported()) {
  ui.chip('chip-mic', 'bad', 'No disponible', 'Se necesita HTTPS y MediaRecorder');
  ui.log('warn', 'Este navegador no permite grabar audio: usa la pestaña «Texto» (entrada de prueba).');
  $('btn-mic').disabled = true;
  $('btn-record').disabled = true;
}
bindUi();
paintButtons();
checkHealth();
setInterval(checkHealth, CONFIG.HEALTH_INTERVAL_MS);
setInterval(loop100, 100);
drawWave();
if (integrated) {
  if (!api.loggedIn) goLogin();
  else api.me().then(afterLogin, (e) => { if (e.status !== 401) ui.log('error', `No se pudo validar la sesión: ${e.message}`); });
} else if (api.loggedIn) afterLogin(); else showLogin();

// ---------------------------------------------------------------- grabación
async function startRecording() {
  if (busy) return;
  const why = inputBlockers();
  if (why.length) { warn(`No se puede grabar: ${why.join(', ')}`); return; }
  interpretGen++;
  controller.grabando();
  busy = true;
  paintButtons();
  try {
    await audio.start();
    ui.chip('chip-mic', 'ok', 'Grabando');
    ui.setText('rec-state', 'Habla ahora… pulsa de nuevo para terminar (máx. 8 s)');
    ui.log('info', 'Grabando audio (el micrófono se libera al terminar)');
  } catch (e) {
    busy = false;
    controller.cancelar('No se pudo grabar');
    ui.chip('chip-mic', 'bad', e.kind === 'denied' ? 'Denegado' : e.kind === 'nodevice' ? 'Sin micrófono' : 'Error');
    ui.setText('rec-state', e.kind === 'denied' ? 'Permiso denegado: usa la pestaña «Texto»' : e.message);
    warn(`${e.message}. Puedes usar la entrada de texto de prueba.`);
    paintButtons();
  }
}

async function finishRecording() {
  if (!audio.recording) return;
  let r;
  try {
    r = await audio.finish();
  } catch (e) {
    busy = false;
    controller.cancelar(e.message);
    ui.chip('chip-mic', 'bad', 'Error');
    warn(e.message);
    paintButtons();
    return;
  }
  ui.chip('chip-mic', 'none', 'Listo');
  ui.log('info', `Audio: ${(r.blob.size / 1024).toFixed(1)} KB · ${(r.durationMs / 1000).toFixed(1)} s · ${r.mime} · nivel ${r.peakRms.toFixed(3)}`);
  // Sin llamar a la IA: audio vacío, incompleto o silencio
  if (r.durationMs < CONFIG.AUDIO.MIN_MS || r.blob.size < 1000) { reject('audio demasiado corto o incompleto', ''); busy = false; paintButtons(); return; }
  if (r.silent) { reject('solo se detectó silencio', ''); busy = false; paintButtons(); return; }
  await interpret({ audio: r });
}

function cancelRecording() {
  if (audio.recording) audio.cancel();
  interpretGen++;
  busy = false;
  controller.cancelar('Grabación cancelada por el usuario');
  ui.chip('chip-mic', 'none', 'Sin usar');
  ui.setText('rec-state', 'Grabación cancelada');
  ui.log('info', 'Grabación cancelada: no se envió nada');
  paintButtons();
}

// ---------------------------------------------------------------- IA
async function interpret({ audio: a, text }) {
  const why = inputBlockers();
  if (why.length) { busy = false; warn(`No se puede interpretar: ${why.join(', ')}`); paintButtons(); return; }
  const gen = ++interpretGen;
  const provider = $('provider-select').value;
  busy = true;
  controller.interpretando();
  paintButtons();
  ui.setText('rec-state', `Interpretando con ${provider === 'groq' ? 'Groq' : 'Gemini'}…`);
  ui.readout('ro-lat', '…', 'wait', 'esperando a la IA');
  ui.log('info', `POST /voice/interpret · ${provider} · ${a ? 'audio' : `texto «${text}»`}`);
  try {
    const p = await ai.interpret({ provider, vehicleId: unit.id, audio: a, text });
    if (gen !== interpretGen) { ui.log('warn', 'Respuesta tardía de la IA ignorada'); return; }
    busy = false;
    ui.readout('ro-lat', `${p.latencia_ms} ms · ${p.ida_vuelta_ms} ms`, 'ok', `IA (${p.modelo}) · ida y vuelta`);
    ui.readout('ro-trans', p.transcripcion ? `«${p.transcripcion}»` : '(vacío)', '', `${p.proveedor} · ${p.entrada}`);
    ui.log('info', `IA ${p.proveedor} (${p.modelo}) en ${p.latencia_ms} ms: ${JSON.stringify({ valido: p.valido, transcripcion: p.transcripcion, codigo: p.codigo, duracion_ms: p.duracion_ms })}`);
    const r = controller.propuesta(p);
    if (r.ok && !r.proposal) ui.setText('rec-state', 'DETENER ejecutado (sin confirmación)');
  } catch (e) {
    if (gen !== interpretGen) return;
    busy = false;
    ui.readout('ro-lat', '—', 'bad', e.kind);
    ui.setText('rec-state', 'La IA no pudo interpretar; intenta de nuevo');
    const msg = e.kind === 'quota' ? `Cuota del proveedor agotada (429): ${e.message}`
      : e.kind === 'timeout' ? `Tiempo agotado: ${e.message}`
      : e.kind === 'json' ? `JSON inválido: ${e.message}` : e.message;
    if (e.status === 401) { api.onExpired(); return; }
    if (e.status === 413 || e.status === 415 || e.status === 422) {
      reject(msg, '');                        // entrada rechazada por el servicio: no es un fallo del sistema
    } else {
      controller.fault(`IA: ${msg}`);          // 429, timeout, JSON inválido, red: invalida y desarma
      ui.chip('chip-ia', 'bad', e.kind === 'quota' ? 'Cuota' : 'Falló', msg);
    }
  } finally {
    paintButtons();
  }
}

function reject(motivo, transcripcion) {
  controller.propuesta({ valido: false, motivo, transcripcion });
}

// ---------------------------------------------------------------- eventos del controlador
function onControllerEvent(type, d) {
  twinHook(type, d);
  switch (type) {
    case 'state':
      ui.modeBadge(d.state, controller.armed);
      if (d.reason) ui.log(d.state === STATES.ERROR ? 'error' : 'info', `[${d.state}] ${d.reason}`);
      if (d.state === STATES.ERROR) { ui.toast(`Envío deshabilitado: ${d.reason}`, 'error', 6000); clearProposal('Error: se invalidó la propuesta', 'bad'); }
      if (d.state !== STATES.GRABANDO && d.state !== STATES.INTERPRETANDO && !audio.recording) $('btn-mic').dataset.busy = 'false';
      paintButtons();
      break;
    case 'armed':
      $('btn-arm').setAttribute('aria-pressed', String(d.armed));
      $('btn-local').setAttribute('aria-pressed', String(!d.armed));
      ui.modeBadge(controller.state, d.armed);
      ui.log(d.armed ? 'ok' : 'info', d.reason);
      break;
    case 'proposal':
      paintProposal(d);
      break;
    case 'rejected':
      ui.readout('ro-prop', 'RECHAZADA', 'bad', d.motivo);
      clearProposal(`Rechazada: ${d.motivo}`, 'bad', d.transcripcion);
      ui.setText('rec-state', 'Orden rechazada; intenta de nuevo');
      ui.log('warn', `Propuesta rechazada: ${d.motivo}${d.transcripcion ? ` («${d.transcripcion}»)` : ''}`);
      break;
    case 'invalidated':
      ui.log('info', `Propuesta ${label(d.codigo)} invalidada: ${d.reason}`);
      if (controller.state !== STATES.CONFIRMADO) clearProposal(`Invalidada: ${d.reason}`, 'idle');
      break;
    case 'request':
      ui.log(d.simulated ? 'sim' : 'info', `${d.simulated ? 'SIMULADO' : 'POST'} #${d.seq} ${label(d.name)}${d.why ? ` (${d.why})` : ''}`);
      if (!d.simulated) ui.readout('ro-http', `#${d.seq} ${d.name} · enviando…`, 'wait');
      break;
    case 'response':
      onResponse(d);
      break;
    case 'log':
      ui.log(d.level, d.msg);
      break;
    default:
  }
}

function onResponse(d) {
  if (d.simulated) { ui.readout('ro-http', `${d.name} · simulado`, 'sim', 'Modo local: no se llamó a la API'); return; }
  if (d.late) { ui.log('warn', `Respuesta tardía #${d.seq} ${d.name} ignorada (HTTP ${d.status || 'sin respuesta'})`); return; }
  if (d.ok) {
    ui.readout('ro-http', `HTTP ${d.status} · ${d.name} · ${d.ms} ms`, 'ok', 'Aceptado por la API (no implica movimiento físico)');
    ui.log('ok', `HTTP ${d.status} #${d.seq} ${d.name} aceptado en ${d.ms} ms`);
    const i = earlyEvents.findIndex((e) => e.name === d.name);
    if (i >= 0) { earlyEvents.splice(i, 1); ui.log('ws', `Evento WSS ${d.name} = #${d.seq} (llegó antes que la respuesta HTTP)`); }
    else pendingEvents.push({ seq: d.seq, name: d.name, at: performance.now() });
  } else {
    const txt = d.status ? `HTTP ${d.status}` : (d.error || 'sin respuesta');
    ui.readout('ro-http', `${txt} · ${d.name}`, 'bad', 'Rechazado o sin respuesta');
    ui.log('error', `#${d.seq} ${d.name}: ${txt}${d.body?.detail ? ` · ${d.body.detail}` : ''}`);
  }
}

function paintProposal(p) {
  $('proposal').dataset.s = 'ready';
  ui.setText('prop-cmd', label(p.codigo));
  ui.setText('prop-sub', `«${p.transcripcion}» · ${p.duracion_ms} ms · ${controller.armed ? 'se ENVIARÁ a la API' : 'modo local: solo se simula'}`);
  ui.readout('ro-prop', `${p.codigo} · ${p.duracion_ms} ms`, 'wait', 'Esperando tu confirmación (caduca en 15 s)');
  ui.setText('rec-state', 'Revisa la propuesta y confirma o descarta');
  $('btn-confirm').dataset.id = String(p.id);
  $('btn-confirm').disabled = false;
  $('btn-reject').disabled = false;
  $('btn-confirm').focus({ preventScroll: true });
}

function clearProposal(sub, s = 'idle', trans) {
  $('proposal').dataset.s = s;
  ui.setText('prop-cmd', s === 'bad' ? 'Sin orden' : '—');
  ui.setText('prop-sub', trans ? `«${trans}» · ${sub}` : sub);
  delete $('btn-confirm').dataset.id;
  $('btn-confirm').disabled = true;
  $('btn-reject').disabled = true;
}

function confirmProposal() {
  const id = Number($('btn-confirm').dataset.id);
  const p = controller.proposal;
  if (!controller.confirmar(id)) return;
  $('proposal').dataset.s = 'sent';
  ui.setText('prop-cmd', label(p.codigo));
  ui.setText('prop-sub', `Confirmado · ${controller.armed ? 'enviado a la API' : 'simulado (modo local)'}${CONFIG.CONTROL.TOGGLES.includes(p.codigo) ? '' : ` · DETENER a los ${p.duracion_ms} ms`}`);
  ui.readout('ro-prop', `${p.codigo} ✓`, 'ok', 'Confirmado por el usuario');
  $('btn-confirm').disabled = true;
  $('btn-reject').disabled = true;
}

// ---------------------------------------------------------------- bucle y onda
function loop100() {
  controller.tick();
  if (audio.recording) ui.setText('rec-time', `${(audio.elapsedMs / 1000).toFixed(1)} / ${(CONFIG.AUDIO.MAX_MS / 1000).toFixed(1)} s`);
  const now = performance.now();
  while (earlyEvents.length && now - earlyEvents[0].at > CONFIG.EVENT_WAIT_MS) earlyEvents.shift();
  while (pendingEvents.length && now - pendingEvents[0].at > CONFIG.EVENT_WAIT_MS) {
    const p = pendingEvents.shift();
    ui.log('warn', `Discrepancia: #${p.seq} ${p.name} fue aceptado pero no llegó su evento WSS en ${CONFIG.EVENT_WAIT_MS / 1000} s`);
  }
}

function drawWave() {
  const c = $('wave');
  const g = c.getContext('2d');
  const w = c.clientWidth;
  const h = c.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  g.lineWidth = 2;
  g.strokeStyle = audio.recording ? (css.getPropertyValue('--bad').trim() || '#ef4444') : (css.getPropertyValue('--line-2').trim() || '#888');
  g.beginPath();
  const has = audio.recording && audio.waveform(waveBuf);
  const n = 128;
  for (let i = 0; i < n; i++) {
    const v = has ? waveBuf[Math.floor((i / n) * waveBuf.length)] : 0;
    const x = (i / (n - 1)) * w;
    const y = h / 2 + v * h * 0.9;
    if (i) g.lineTo(x, y); else g.moveTo(x, y);
  }
  g.stroke();
  requestAnimationFrame(drawWave);
}

// ---------------------------------------------------------------- WSS
function onWsStatus(status, prev, reason) {
  twin?.connection(status === 'ONLINE');
  const map = { ONLINE: ['ok', 'En línea'], CONNECTING: ['wait', 'Conectando'], RETRY: ['wait', 'Reintentando'], FAILED: ['bad', 'Falló'], OFFLINE: ['off', 'Desconectado'] };
  const [s, txt] = map[status] ?? ['off', status];
  ui.chip('chip-ws', s, txt, reason || undefined);
  if (reason) ui.log(status === 'FAILED' ? 'error' : 'warn', reason);
  if (status !== 'ONLINE' && controller.armed) controller.fault(`WSS ${txt.toLowerCase()}${reason ? `: ${reason}` : ''}`);
  if (status === 'ONLINE' && prev && prev !== 'CONNECTING') ui.log('info', 'WSS reconectado. El envío sigue deshabilitado: rearma manualmente (no se reenvía nada).');
  paintButtons();
}

function onWsMessage(m) {
  twin?.wss(m);
  const hora = typeof m.timestamp === 'string' ? new Date(m.timestamp).toLocaleTimeString('es-MX', { hour12: false }) : '';
  switch (m.tipo) {
    case 'estado':
      setEsp(m.dispositivo_en_linea);
      ui.readout('ro-ws', `estado · último ${m.comando ?? '—'} · ${hora}`, '', 'Estado inicial emitido por el backend al conectar');
      break;
    case 'dispositivo':
      setEsp(m.conectado);
      ui.log('ws', `WSS dispositivo · ESP ${m.conectado ? 'conectado' : 'desconectado'}`);
      break;
    case 'movimiento': {
      const mine = m.origen === CONFIG.ORIGEN;
      let match = null;
      if (mine) {
        const i = pendingEvents.findIndex((p) => p.name === m.comando);
        if (i >= 0) match = pendingEvents.splice(i, 1)[0];
        else earlyEvents.push({ name: m.comando, at: performance.now() });
      }
      const lag = match ? ` · +${Math.round(performance.now() - match.at)} ms tras HTTP` : '';
      ui.readout('ro-ws', `movimiento · ${m.comando} (código ${m.codigo}) · ${hora}`, mine ? 'ok' : '',
        `origen ${m.origen}${match ? ` · corresponde a #${match.seq}${lag}` : mine ? '' : ' · enviado por otra fuente'}`);
      ui.log('ws', `WSS movimiento ${m.comando} código ${m.codigo} origen ${m.origen}${match ? ` = #${match.seq}${lag}` : ''}`);
      break;
    }
    case 'acceso_revocado':
    case 'reserva_fin':
      controller.fault(`El backend revocó el acceso (${m.tipo})`);
      break;
    default:
      ui.log('ws', `WSS ${m.tipo}${m.comando ? ` ${m.comando}` : ''}`);
  }
}

function setEsp(online) {
  if (typeof online !== 'boolean') return;
  espOnline = online;
  const hw = CONFIG.ALLOW_HARDWARE;
  ui.chip('chip-esp', online ? (hw ? 'ok' : 'bad') : (hw ? 'off' : 'ok'), online ? 'EN LÍNEA' : 'Desconectado',
    online ? (hw ? 'El microcontrolador está conectado: las órdenes confirmadas mueven el carrito real' : 'El microcontrolador de esta unidad está conectado: la práctica no debe mover hardware')
      : (hw ? 'El carrito real no está conectado' : 'Sin hardware conectado (correcto para la práctica)'));
  if (online && controller.armed && !CONFIG.ALLOW_HARDWARE) controller.fault('El ESP8266 de esta unidad se conectó: envío bloqueado (práctica sin hardware)');
  paintButtons();
}

// ---------------------------------------------------------------- salud API / RDS / IA
async function checkHealth() {
  try { await api.health(); apiOk = true; ui.chip('chip-api', 'ok', 'En línea'); } catch (e) {
    apiOk = false;
    ui.chip('chip-api', 'bad', 'Caída', e.message);
    if (controller.armed) controller.fault(`API no responde: ${e.message}`);
  }
  try { await api.healthDb(); ui.chip('chip-rds', 'ok', 'Disponible'); } catch (e) {
    if (e.status === 404) ui.chip('chip-rds', 'off', 'Sin verificar', 'El backend no expone diagnóstico de base de datos');
    else ui.chip('chip-rds', apiOk ? 'bad' : 'off', apiOk ? 'No disponible' : 'Sin verificar', e.message);
  }
  try { aiHealth = await ai.health(); } catch (e) { aiHealth = null; ui.chip('chip-ia', 'bad', 'Sin servicio', e.message); }
  paintAi();
  paintButtons();
}

function paintAi() {
  if (!aiHealth) return;
  const id = $('provider-select').value;
  const p = aiHealth.proveedores?.[id];
  if (p?.configurado) ui.chip('chip-ia', 'ok', p.modelo || 'Lista', `Proveedor ${id} configurado en el servidor`);
  else ui.chip('chip-ia', 'bad', 'Sin clave', `El servidor no tiene clave para ${id}`);
}

// ---------------------------------------------------------------- sesión y unidad
function showLogin(msg) {
  $('login-form').hidden = false;
  $('session-box').hidden = true;
  unit = null;
  ui.chip('chip-unit', 'off', '—');
  if (msg) { $('login-error').textContent = msg; $('login-error').hidden = false; }
  ui.chip('chip-ws', 'off', 'Desconectado');
  ui.chip('chip-esp', 'off', '—');
  paintButtons();
}

async function login(e) {
  e.preventDefault();
  const user = $('login-user').value.trim();
  const pass = $('login-pass').value;
  $('login-error').hidden = true;
  if (!user || !pass) { $('login-error').textContent = 'Escribe usuario y contraseña.'; $('login-error').hidden = false; return; }
  $('login-submit').disabled = true;
  try {
    await api.login(user, pass);
    $('login-pass').value = '';
    ui.log('ok', `Sesión iniciada como ${api.user.nombre} (${api.user.tipo})`);
    await afterLogin();
  } catch (err) {
    $('login-error').textContent = err.status === 401 ? 'Usuario o contraseña incorrectos.' : err.message;
    $('login-error').hidden = false;
  } finally {
    $('login-submit').disabled = false;
  }
}

async function afterLogin() {
  $('login-form').hidden = true;
  $('session-box').hidden = false;
  ui.setUser(api.user);
  try {
    let list;
    guestAllowed = null;
    if (api.user?.tipo === 'INVITADO') {
      if (!integrated) { showLogin('Usa una cuenta de Administrador o Usuario.'); return; }
      let r = null;
      try { r = await api.reserva(); } catch (e) { if (e.status !== 404) throw e; }
      if (!r?.id) {
        ui.setText('unit-note', 'No tienes una unidad reservada. Resérvala en el catálogo de CONTROL.');
        $('unit-note').dataset.s = 'bad';
        ui.log('warn', 'Invitado sin reserva vigente: reserva una unidad de exhibición en CONTROL (Catálogo).');
        return;
      }
      guestAllowed = r.permitidos ? new Set(r.permitidos) : null;
      list = [{ id: r.id, codigo: 'Exhibición', nombre: 'Unidad reservada', modelo: '', estado: 'EXHIBICION', activo: true, dispositivo: false }];
    } else {
      list = await api.unidades();
    }
    const sel = $('unit-select');
    sel.replaceChildren(...list.map((u) => ui.el('option', { value: u.id },
      `${u.dispositivo ? '● ' : ''}${u.codigo} · ${u.modelo || u.nombre}${u.estado ? ` · ${u.estado}` : ''}`)));
    sel.disabled = list.length < 2;
    if (!list.length) { ui.setText('unit-note', 'Esta cuenta no tiene unidades.'); return; }
    const pick = pickUnit(list);
    sel.value = String(pick.id);
    await selectUnit(pick.id);
  } catch (err) {
    ui.log('error', `No se pudieron cargar las unidades: ${err.message}`);
  }
}

async function selectUnit(id) {
  twin?.setVehicle(id);
  if (controller.armed) controller.desarmar('Cambio de unidad: envío deshabilitado');
  controller.cancelar('Cambio de unidad');
  pendingEvents.length = 0;
  catalogNames = null;
  controller.setCatalog([]);
  unit = null;
  ws.disconnect();
  paintButtons();
  try {
    const [v, cat] = await Promise.all([api.vehiculo(id), api.comandos(id)]);
    unit = { id: v.id, nombre: v.nombre, codigo: v.codigo };
    savePreferredUnit(v.id);
    adapter.configure(v.id, guestAllowed ? cat.filter((c) => guestAllowed.has(c.nombre)) : cat);
    ui.chip('chip-unit', 'ok', v.codigo || `#${v.id}`, v.nombre);
    catalogNames = new Set(adapter.names);
    controller.setCatalog(adapter.names);
    renderPhrases();
    setEsp(v.dispositivo);
    ui.setText('unit-note', `${catalogNames.size} comandos disponibles para la IA`);
    $('unit-note').dataset.s = 'ok';
    ui.log('info', `Unidad ${v.id} ${v.codigo} (${v.nombre}): catálogo ${[...catalogNames].join(', ')}`);
    ws.connect(v.id, api.token);
  } catch (err) {
    ui.setText('unit-note', err.message);
    $('unit-note').dataset.s = 'bad';
    ui.log('error', `Unidad ${id}: ${err.message}`);
  }
  paintButtons();
}

async function logout() {
  controller.desarmar('Sesión cerrada');
  ws.disconnect();
  await api.logout();
  ui.log('info', 'Sesión cerrada');
  if (integrated) { goLogin(); return; }
  showLogin();
}

// ---------------------------------------------------------------- interfaz
function fillProviders() {
  const sel = $('provider-select');
  sel.replaceChildren(...CONFIG.PROVIDERS.map((p) => ui.el('option', { value: p.id }, p.nombre)));
  let saved = null;
  try { saved = localStorage.getItem(PROVIDER_KEY); } catch { /* */ }
  if (saved && CONFIG.PROVIDERS.some((p) => p.id === saved)) sel.value = saved;
}

function renderPhrases() {
  const rows = FRASES.filter(([, c]) => !catalogNames || catalogNames.has(c)).map(([f, c]) =>
    ui.el('tr', {}, ui.el('td', {}, `«${f}»`), ui.el('td', {}, ui.el('code', {}, c), NOMBRE[c] ? ui.el('small', {}, NOMBRE[c]) : null)));
  $('legend').tBodies[0].replaceChildren(...rows);
}

/** Motivos por los que no se puede grabar ni interpretar (no depende del modo local/real). */
function inputBlockers() {
  const r = [];
  if (!api.loggedIn) r.push('sin sesión');
  if (!unit) r.push('sin unidad');
  if (!catalogNames?.size) r.push('sin catálogo');
  const p = aiHealth?.proveedores?.[$('provider-select').value];
  if (!aiHealth) r.push('servicio de IA no disponible');
  else if (!p?.configurado) r.push('el proveedor elegido no tiene clave en el servidor');
  return r;
}

function armBlockers() {
  const r = [];
  if (!api.loggedIn) r.push('sin sesión');
  if (!unit) r.push('sin unidad');
  if (!catalogNames?.size) r.push('sin catálogo');
  if (ws.status !== 'ONLINE') r.push('WSS no está en línea');
  if (apiOk !== true) r.push('API AWS no verificada');
  if (espOnline && !CONFIG.ALLOW_HARDWARE) r.push('el ESP8266 de esta unidad está en línea (la práctica no conecta hardware)');
  return r;
}

function paintButtons() {
  const rec = audio.recording;
  const thinking = controller.state === STATES.INTERPRETANDO;
  const canMic = AudioManager.supported();
  $('btn-mic').setAttribute('aria-pressed', String(rec));
  $('btn-mic').dataset.busy = String(thinking);
  $('btn-mic').disabled = !canMic || thinking;
  $('btn-record').disabled = !canMic || rec || thinking;
  $('btn-finish').disabled = !rec;
  $('btn-cancel').disabled = !(rec || thinking);
  $('text-submit').disabled = rec || thinking;
  if (!rec) ui.setText('rec-time', `0.0 / ${(CONFIG.AUDIO.MAX_MS / 1000).toFixed(1)} s`);
  const blockers = armBlockers();
  $('btn-arm').title = blockers.length && !controller.armed ? `No disponible: ${blockers.join(', ')}` : 'Las órdenes confirmadas se envían a la API';
}

function toggleArm() {
  if (controller.armed) return;
  const blockers = armBlockers();
  if (blockers.length) { warn(`No se puede habilitar el envío: ${blockers.join(', ')}`); return; }
  controller.armar();
  clearProposal('Envío real habilitado. Graba una nueva orden.', 'idle');
}

function emergencyStop(reason) {
  if (audio.recording) audio.cancel();
  interpretGen++;
  busy = false;
  controller.detener(reason);
  clearProposal(`${reason}: todo invalidado`, 'bad');
  ui.readout('ro-prop', 'DETENER', 'bad', reason);
  paintButtons();
}

function warn(msg) { ui.log('warn', msg); ui.toast(msg, 'warn', 5000); }

function bindUi() {
  audio.onAutoStop = () => { ui.log('info', 'Límite de 8 s: grabación detenida automáticamente'); finishRecording(); };
  $('btn-mic').addEventListener('click', () => (audio.recording ? finishRecording() : startRecording()));
  $('btn-record').addEventListener('click', startRecording);
  $('btn-finish').addEventListener('click', finishRecording);
  $('btn-cancel').addEventListener('click', cancelRecording);
  $('btn-confirm').addEventListener('click', confirmProposal);
  $('btn-reject').addEventListener('click', () => { controller.cancelar('Propuesta descartada por el usuario'); ui.setText('rec-state', 'Propuesta descartada'); });
  $('btn-local').addEventListener('click', () => { if (controller.armed) controller.desarmar('Modo local'); });
  $('btn-arm').addEventListener('click', toggleArm);
  $('btn-stop').addEventListener('click', () => emergencyStop('DETENER (botón)'));
  $('btn-log-clear').addEventListener('click', ui.clearLog);
  $('login-form').addEventListener('submit', login);
  $('btn-logout').addEventListener('click', logout);
  $('unit-select').addEventListener('change', (e) => selectUnit(Number(e.target.value)));
  $('provider-select').addEventListener('change', (e) => {
    try { localStorage.setItem(PROVIDER_KEY, e.target.value); } catch { /* */ }
    controller.cancelar(`Cambio de proveedor a ${e.target.value}`);
    ui.log('info', `Proveedor de IA: ${e.target.value}`);
    paintAi();
  });
  $('text-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = $('text-input').value.trim();
    if (!t) { warn('Escribe una instrucción'); return; }
    controller.grabando();          // invalida cualquier propuesta anterior
    interpret({ text: t });
  });

  // Teclado: Espacio/Escape = DETENER (salvo al escribir)
  const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || (e.code === 'Space' && !typing())) {
      e.preventDefault();
      if (!e.repeat) emergencyStop(`DETENER (tecla ${e.key === 'Escape' ? 'Escape' : 'Espacio'})`);
    }
  }, true);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    if (audio.recording) { audio.cancel(); busy = false; }
    interpretGen++;
    controller.suspender('Página oculta: propuesta cancelada');
    paintButtons();
  });
  window.addEventListener('pagehide', () => { if (controller.armed) controller.detener('Cierre de página'); });
  window.addEventListener('offline', () => {
    ui.chip('chip-api', 'bad', 'Sin red');
    if (controller.armed) controller.fault('Se perdió la conexión de red (no se puede afirmar un DETENER remoto)', { tryStop: false });
  });
  window.addEventListener('online', () => { ui.log('info', 'Red restablecida. El envío sigue deshabilitado hasta rearmar.'); checkHealth(); });
}

/** Gemelo 3D: en modo local las órdenes simuladas lo mueven (DEMO); con envío real solo los eventos WSS (REAL). */
function twinHook(type, d) {
  if (!twin) return;
  if (type === 'request' && d.simulated) twin.local(d.name);
  if (type === 'state' || type === 'armed') twin.setMode(controller.armed ? MODES.REAL : MODES.DEMO);
}
