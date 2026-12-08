/** Cliente de IA con fetch simulado: FormData, errores 429/504/JSON y contrato de la respuesta. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AiClient, AiError } from '../frontend/js/ai-client.js';

function fakeFetch(status, body, raw) {
  const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { ok: status < 400, status, text: async () => raw ?? JSON.stringify(body) }; };
  return calls;
}
const ai = new AiClient({ base: 'https://x', getToken: () => 'tok' });
const OK = { valido: true, transcripcion: 'avanza', codigo: 'AVANZAR', duracion_ms: 800, motivo: null, proveedor: 'groq', modelo: 'm', entrada: 'texto', latencia_ms: 10 };

test('envía FormData sin Content-Type manual y con la sesión', async () => {
  const calls = fakeFetch(200, OK);
  const r = await ai.interpret({ provider: 'groq', vehicleId: 4, text: 'avanza' });
  assert.equal(r.codigo, 'AVANZAR');
  assert.ok(calls[0].opts.body instanceof FormData);
  assert.equal(calls[0].opts.headers['Content-Type'], undefined);
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].opts.body.get('proveedor'), 'groq');
  assert.equal(calls[0].opts.body.get('texto'), 'avanza');
  assert.equal(calls[0].url, 'https://x/voice/interpret');
});

test('audio: adjunta el archivo y la duración', async () => {
  const calls = fakeFetch(200, OK);
  await ai.interpret({ provider: 'gemini', vehicleId: 4, audio: { blob: new Blob(['abc'], { type: 'audio/webm' }), mime: 'audio/webm', durationMs: 2300 } });
  assert.equal(calls[0].opts.body.get('duracion_ms'), '2300');
  assert.equal(calls[0].opts.body.get('audio').name, 'voz.webm');
});

test('429 = cuota, 504 = timeout, JSON roto y contrato incumplido = error', async () => {
  fakeFetch(429, { detail: 'Cuota agotada' });
  await assert.rejects(ai.interpret({ provider: 'groq', vehicleId: 4, text: 'x' }), (e) => e instanceof AiError && e.kind === 'quota');
  fakeFetch(504, { detail: 'lento' });
  await assert.rejects(ai.interpret({ provider: 'groq', vehicleId: 4, text: 'x' }), (e) => e.kind === 'timeout');
  fakeFetch(200, null, '<html>');
  await assert.rejects(ai.interpret({ provider: 'groq', vehicleId: 4, text: 'x' }), (e) => e.kind === 'json');
  fakeFetch(200, { ...OK, duracion_ms: '800' });
  await assert.rejects(ai.interpret({ provider: 'groq', vehicleId: 4, text: 'x' }), (e) => e.kind === 'json');
});

test('sin red', async () => {
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(ai.interpret({ provider: 'groq', vehicleId: 4, text: 'x' }), (e) => e.kind === 'network');
});
