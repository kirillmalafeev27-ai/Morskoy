'use strict';

// Запрос к модели без сети: fetch подменён. Проверяется то, что стоит денег.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const MODULE = path.join(__dirname, '..', 'quiz-generation.js');
const ANSWER = `AUFGABEN
1. Format: satzvarianten
Anweisung: Выбери грамматически правильный вариант.
Aufgabe: Sein Zug fährt um sechs. (vorhaben – früh aufstehen)
A) Er hat vor, morgen früh aufzustehen.
B) Er hat vor, morgen früh zu aufstehen.
C) Er hat vor, morgen früh aufstehen zu.
D) Er hat vor, morgen früh aufstehen.

LÖSUNGEN
1: A = Er hat vor, morgen früh aufzustehen.`;

const ENV_KEYS = ['AI_MODELS', 'AITUNNEL_MODELS', 'AI_REASONING_EFFORT', 'AI_TIMEOUT_MS', 'AI_MAX_FAILURES', 'AI_PAUSE_MS'];
const realFetch = global.fetch;
const realWarn = console.warn;
let calls;

function load(env = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, { AITUNNEL_API_KEY: 'test-key' }, env);
  delete require.cache[require.resolve(MODULE)];
  const routes = {};
  require(MODULE).installQuizRoutes({
    get: (p, h) => { routes[`GET ${p}`] = h; },
    post: (p, h) => { routes[`POST ${p}`] = h; },
  });
  return async (body = {}) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(data) { this.body = data; return this; },
    };
    await routes['POST /api/generate-questions']({ body: { level: 'B1', grammarTopic: 'Infinitiv mit zu', count: 1, ...body } }, res);
    return res;
  };
}

function mockFetch(handler) {
  calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    return handler(body, calls.length, options);
  };
}

const reply = (content, finish = 'stop') =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }] }), { status: 200 });

test.beforeEach(() => { console.warn = () => {}; });
test.afterEach(() => { global.fetch = realFetch; console.warn = realWarn; });

test('gpt-6-luna по умолчанию, AI_MODELS важнее AITUNNEL_MODELS', async () => {
  mockFetch(() => reply(ANSWER));
  await load()();
  assert.strictEqual(calls[0].model, 'gpt-6-luna');
  mockFetch(() => reply(ANSWER));
  await load({ AI_MODELS: 'gpt-a', AITUNNEL_MODELS: 'gpt-b' })();
  assert.strictEqual(calls[0].model, 'gpt-a');
});

test('reasoning_effort=low уходит в запросе, на отказ 400 — повтор без него', async () => {
  mockFetch((body, n) => (n === 1 ? new Response('Unsupported parameter: reasoning_effort', { status: 400 }) : reply(ANSWER)));
  const res = await load()();
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(calls[0].reasoning_effort, 'low');
  assert.strictEqual(calls[1].reasoning_effort, undefined);
});

test('мгновенный HTTP-отказ — следующая модель; таймаут и пустой ответ — стоп', async () => {
  mockFetch((body) => (body.model === 'gpt-6-luna' ? new Response('no such model', { status: 404 }) : reply(ANSWER)));
  assert.strictEqual((await load({ AI_MODELS: 'gpt-6-luna,gpt-4o' })()).statusCode, 200);
  assert.deepStrictEqual(calls.map((c) => c.model), ['gpt-6-luna', 'gpt-4o']);

  mockFetch((body, n, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  assert.strictEqual((await load({ AI_MODELS: 'gpt-6-luna,gpt-4o', AI_TIMEOUT_MS: '30' })()).statusCode, 504);
  assert.strictEqual(calls.length, 1, 'после оплаченного таймаута следующая модель не вызывается');

  mockFetch(() => reply('', 'length'));
  assert.strictEqual((await load({ AI_MODELS: 'gpt-6-luna,gpt-4o' })()).statusCode, 502);
  assert.strictEqual(calls.length, 1);
});

test('нечитаемый ответ попадает в detail; после 3 неудач подряд — пауза без вызовов', async () => {
  mockFetch(() => reply('Entschuldigung, das kann ich nicht.'));
  const generate = load();
  const first = await generate();
  assert.strictEqual(first.statusCode, 502);
  assert.match(first.body.detail, /Entschuldigung/);
  await generate();
  await generate();
  assert.strictEqual(calls.length, 3);
  const paused = await generate();
  assert.strictEqual(paused.statusCode, 503);
  assert.strictEqual(calls.length, 3, 'во время паузы платных вызовов нет');
});
