/** Controlador de voz: confirmación explícita, pulsos, DETENER directo, fallos y respuestas tardías. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandController, STATES } from '../frontend/js/command-controller.js';
import { CONFIG } from '../frontend/js/config.js';

const CAT = ['AVANZAR', 'RETROCEDER', 'GIRAR_IZQUIERDA', 'GIRAR_DERECHA', 'SUBIR_BRAZO', 'BAJAR_BRAZO', 'ABRIR_PALA', 'CERRAR_PALA', 'DETENER', 'ENCENDER', 'LUCES', 'BOCINA', 'DEMO'];
const tick = () => new Promise((r) => setImmediate(r));

function rig({ fail = false, status = 201 } = {}) {
  const sent = []; const ev = []; let now = 0; const pend = [];
  const sink = { manual: false, send(n) { sent.push(n); if (sink.manual) return new Promise((res, rej) => pend.push({ res, rej })); return fail ? Promise.reject(Object.assign(new Error('caída'), { status: 0 })) : Promise.resolve({ status, body: {} }); } };
  const c = new CommandController({ control: CONFIG.CONTROL, stop: 'DETENER', sink, now: () => now, onEvent: (t, d) => ev.push([t, d]) });
  c.setCatalog(CAT);
  return { c, sent, ev, sink, pend, adv: (ms) => { now += ms; c.tick(now); }, get now() { return now; } };
}
const P = (codigo, extra = {}) => ({ valido: true, transcripcion: 'x', codigo, duracion_ms: 800, ...extra });

test('inicia desarmado y en modo local simula sin llamar a la API', async () => {
  const r = rig();
  assert.equal(r.c.state, STATES.DESARMADO);
  assert.equal(r.c.armed, false);
  const { proposal } = r.c.propuesta(P('AVANZAR'));
  r.c.confirmar(proposal.id);
  r.adv(900); await tick();
  assert.deepEqual(r.sent, []);
  assert.ok(r.ev.some(([t, d]) => t === 'request' && d.simulated && d.name === 'AVANZAR'));
});

test('armado: sin confirmación no se envía nada; con confirmación, pulso y DETENER', async () => {
  const r = rig(); r.c.armar();
  const { proposal } = r.c.propuesta(P('SUBIR_BRAZO', { duracion_ms: 600 }));
  assert.equal(r.c.state, STATES.PROPUESTA);
  r.adv(5000); await tick();
  assert.deepEqual(r.sent, []);
  r.c.confirmar(proposal.id); await tick();
  assert.deepEqual(r.sent, ['SUBIR_BRAZO']);
  assert.equal(r.c.state, STATES.CONFIRMADO);
  r.adv(599); await tick(); assert.equal(r.sent.length, 1);
  r.adv(2); await tick();
  assert.deepEqual(r.sent, ['SUBIR_BRAZO', 'DETENER']);
});

test('una confirmación = una orden; reconfirmar o confirmar una vieja no hace nada', async () => {
  const r = rig(); r.c.armar();
  const a = r.c.propuesta(P('AVANZAR')).proposal;
  const b = r.c.propuesta(P('RETROCEDER')).proposal;      // reemplaza a la anterior
  assert.equal(r.c.confirmar(a.id), false);
  assert.equal(r.c.confirmar(b.id), true);
  assert.equal(r.c.confirmar(b.id), false);
  await tick();
  assert.deepEqual(r.sent, ['RETROCEDER']);
});

test('la propuesta caduca a los 15 s', async () => {
  const r = rig(); r.c.armar();
  const { proposal } = r.c.propuesta(P('AVANZAR'));
  r.adv(15001);
  assert.equal(r.c.confirmar(proposal.id), false);
  await tick(); assert.deepEqual(r.sent, []);
});

test('validación propia: código fuera del catálogo, duración fuera de rango, tipos erróneos o inválida', () => {
  const r = rig(); r.c.armar();
  for (const p of [P('VOLAR'), P('AVANZAR', { duracion_ms: 50 }), P('AVANZAR', { duracion_ms: 5000 }), P('AVANZAR', { duracion_ms: '800' }),
    P('AVANZAR', { valido: false }), P(null), P(42), null, { valido: 'true', codigo: 'AVANZAR', duracion_ms: 800 }]) {
    assert.equal(r.c.propuesta(p).ok, false, JSON.stringify(p));
  }
  assert.equal(r.c.proposal, null);
  assert.ok(r.ev.filter(([t]) => t === 'rejected').length >= 9);
});

test('nueva propuesta durante un pulso: al confirmar, primero DETENER (un solo movimiento)', async () => {
  const r = rig(); r.c.armar();
  r.c.confirmar(r.c.propuesta(P('AVANZAR', { duracion_ms: 1000 })).proposal.id);
  r.adv(300);
  r.c.confirmar(r.c.propuesta(P('GIRAR_DERECHA')).proposal.id); await tick();
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER', 'GIRAR_DERECHA']);
});

test('funciones (luces, bocina, encender, demo) no llevan DETENER automático', async () => {
  const r = rig(); r.c.armar();
  r.c.confirmar(r.c.propuesta(P('LUCES', { duracion_ms: 500 })).proposal.id);
  r.adv(2000); await tick();
  assert.deepEqual(r.sent, ['LUCES']);
});

test('«detente» por voz se ejecuta sin confirmación y no desarma', async () => {
  const r = rig(); r.c.armar();
  r.c.confirmar(r.c.propuesta(P('AVANZAR')).proposal.id);
  r.c.propuesta(P('DETENER', { duracion_ms: 500 })); await tick();
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
  assert.equal(r.c.armed, true);
});

test('DETENER directo (sin IA) cancela la propuesta, envía y desarma', async () => {
  const r = rig(); r.c.armar();
  const { proposal } = r.c.propuesta(P('AVANZAR'));
  r.c.detener('botón'); await tick();
  assert.deepEqual(r.sent, ['DETENER']);
  assert.equal(r.c.armed, false);
  assert.equal(r.c.confirmar(proposal.id), false);
});

test('fallo (WSS, 429, JSON inválido…) invalida, desarma, ERROR e intenta DETENER si estaba armado', async () => {
  const r = rig(); r.c.armar();
  r.c.confirmar(r.c.propuesta(P('AVANZAR')).proposal.id);
  const { proposal } = r.c.propuesta(P('RETROCEDER'));
  r.c.fault('WSS desconectado'); await tick();
  assert.equal(r.c.state, STATES.ERROR);
  assert.equal(r.c.armed, false);
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
  assert.equal(r.c.confirmar(proposal.id), false);
});

test('fallo de red al enviar: ERROR sin reintentos ni reenvío automático', async () => {
  const r = rig({ fail: true }); r.c.armar();
  r.c.confirmar(r.c.propuesta(P('AVANZAR')).proposal.id); await tick(); await tick();
  assert.equal(r.c.state, STATES.ERROR);
  assert.deepEqual(r.sent, ['AVANZAR']);          // sin red no se puede afirmar un DETENER remoto
  r.c.armar();
  r.adv(5000); await tick();
  assert.deepEqual(r.sent, ['AVANZAR'], 'tras rearmar no se reenvía nada');
});

test('respuesta tardía tras DETENER se ignora', async () => {
  const r = rig(); r.c.armar(); r.sink.manual = true;
  r.c.confirmar(r.c.propuesta(P('AVANZAR')).proposal.id);
  r.c.detener('botón');
  r.pend[0].res({ status: 409, body: {} });
  r.pend[1].res({ status: 201, body: {} });
  await tick(); await tick();
  assert.notEqual(r.c.state, STATES.ERROR);
  assert.ok(r.ev.some(([t, d]) => t === 'response' && d.late));
});

test('suspender (página oculta / cambio de modo) cancela propuesta y detiene el pulso', async () => {
  const r = rig(); r.c.armar();
  r.c.confirmar(r.c.propuesta(P('AVANZAR')).proposal.id);
  r.c.propuesta(P('RETROCEDER'));
  r.c.suspender('página oculta'); await tick();
  assert.equal(r.c.proposal, null);
  assert.deepEqual(r.sent, ['AVANZAR', 'DETENER']);
});
