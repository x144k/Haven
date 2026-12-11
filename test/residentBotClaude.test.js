'use strict';

// The resident bot's Claude client (src/residentBot/claude.js): the request
// shape that keeps the prompt cache, effort per message, the lookup loop,
// refusals, fallbacks, caps and the ledger. A fake client stands in for the
// API; one test sends a request through the real SDK to a fake fetch.
//
//   node --test test/residentBotClaude.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { openShelf } = require('../src/residentBot/shelf');
const { createBudget } = require('../src/residentBot/budget');
const C = require('../src/residentBot/claude');

const SYSTEM = 'You are a helpful librarian.';
const TOOLS = [{ name: 'search', description: 'Search the books.', input_schema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false }, strict: true }];
const user = (text) => ({ role: 'user', content: text });
const usage = (out = 10) => ({ input_tokens: 100, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null, iterations: null });
const reply = (content, stop = 'end_turn', extra = {}) => ({ model: C.MODEL, stop_reason: stop, content, usage: usage(), ...extra });
const text = (t) => ({ type: 'text', text: t });
const thinking = (sig) => ({ type: 'thinking', thinking: '', signature: sig });
const call = (id, q) => ({ type: 'tool_use', id, name: 'search', input: { q } });

// Answers each request with the next scripted response and keeps a copy of
// every request as it was sent.
function fakeClient(responses) {
  const sent = [];
  const next = () => {
    const r = responses.shift();
    if (r instanceof Error) throw r;
    if (!r) throw new Error('no scripted response left');
    return r;
  };
  return {
    sent,
    beta: { messages: { stream: (params, opts) => { sent.push({ params: structuredClone(params), opts }); return { finalMessage: async () => next() }; } } },
    messages: { create: async (params) => { sent.push({ params: structuredClone(params) }); return next(); } },
  };
}

function setup(responses, budgetOpts = {}) {
  const db = openShelf(':memory:');
  const events = [];
  const budget = createBudget(db, { now: () => new Date('2026-12-11T10:00:00Z'), onEvent: e => events.push(e), ...budgetOpts });
  return { db, budget, events, client: fakeClient(responses) };
}

test('a reply runs at high effort with the cached prefix and the betas it needs', async () => {
  const s = setup([reply([thinking('s1'), text('Hello there.')])]);
  const r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, tools: TOOLS, messages: [user('Hi')] });
  assert.equal(r.status, 'done');
  assert.equal(r.text, 'Hello there.');
  assert.deepEqual(r.appended, [{ role: 'assistant', content: [thinking('s1'), text('Hello there.')] }]);
  const p = s.client.sent[0].params;
  assert.equal(p.model, 'claude-opus-5-5');
  assert.deepEqual(p.output_config, { effort: 'high' });
  assert.deepEqual(p.thinking, { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } });
  assert.equal(p.fallbacks, 'default');
  assert.deepEqual(p.cache_control, { type: 'ephemeral' });
  assert.deepEqual(p.system, [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral', ttl: '1h' } }]);
  assert.deepEqual(p.betas, ['mid-conversation-output-config-2026-07-01', 'server-side-fallback-2026-07-01', 'thinking-binding-controls-2026-08-01', 'compact-2026-01-12']);
  assert.deepEqual(p.context_management, { edits: [{ type: 'compact_20260112' }] });
  assert.deepEqual(p.messages, [user('Hi')], 'no effort message when the level is already high');
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 1);
});

test('a hard turn raises effort with a message after it, and the level holds until changed', async () => {
  const s = setup([reply([text('Deep answer.')]), reply([text('Still deep.')]), reply([text('Light.')])]);
  let convo = [user('A hard question')];
  let r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: convo, effort: 'xhigh' });
  const raise = { role: 'system', content: [], output_config: { effort: 'xhigh' } };
  assert.deepEqual(r.appended[0], raise);
  assert.deepEqual(s.client.sent[0].params.messages, [user('A hard question'), raise]);
  convo = [...convo, ...r.appended, user('Another hard one')];
  r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: convo, effort: 'xhigh' });
  assert.equal(r.appended.length, 1, 'already at xhigh');
  convo = [...convo, ...r.appended, user('Thanks!')];
  r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: convo, effort: 'high' });
  assert.deepEqual(r.appended[0], { role: 'system', content: [], output_config: { effort: 'high' } });
  // The top level never changes, and each request extends the one before.
  const sent = s.client.sent.map(x => x.params);
  assert.ok(sent.every(p => p.output_config.effort === 'high'));
  for (let i = 1; i < sent.length; i++) assert.deepEqual(sent[i].messages.slice(0, sent[i - 1].messages.length), sent[i - 1].messages);
  assert.deepEqual(s.db.prepare('SELECT effort FROM usage ORDER BY id').all().map(x => x.effort), ['xhigh', 'xhigh', 'high']);
  await assert.rejects(C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: convo, effort: 'max' }), /effort must be/);
});

test('lookups loop until the reply, with each round answered in one message', async () => {
  const s = setup([
    reply([thinking('a'), call('t1', 'grace'), call('t2', 'faith')], 'tool_use'),
    reply([thinking('b'), call('t3', 'hope')], 'tool_use'),
    reply([text('Found it.')]),
  ]);
  const seen = [];
  const execute = async (name, input) => {
    seen.push(input.q);
    if (input.q === 'faith') throw new Error('index busy');
    return input.q === 'hope' ? 'plain text' : [{ id: 1, text: 'a passage' }];
  };
  const r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, tools: TOOLS, execute, messages: [user('Look it up')] });
  assert.equal(r.status, 'done');
  assert.equal(r.text, 'Found it.');
  assert.equal(r.toolCalls, 3);
  assert.deepEqual(seen, ['grace', 'faith', 'hope']);
  assert.deepEqual(r.appended[1], { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 't1', content: '[{"id":1,"text":"a passage"}]' },
    { type: 'tool_result', tool_use_id: 't2', content: 'The lookup failed: index busy', is_error: true },
  ] });
  assert.deepEqual(r.appended.map(m => m.role), ['assistant', 'user', 'assistant', 'user', 'assistant']);
  assert.equal(s.client.sent.length, 3);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM usage').get().n, 3);
});

test('past the lookup limit the model is told to answer with what it has', async () => {
  const s = setup([reply([call('t1', 'a'), call('t2', 'b')], 'tool_use'), reply([text('Done.')])]);
  let n = 0;
  const r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, tools: TOOLS, execute: async () => `r${++n}`, messages: [user('Go')], maxToolCalls: 1 });
  assert.equal(n, 1);
  assert.equal(r.appended[1].content[1].is_error, true);
  assert.match(r.appended[1].content[1].content, /No more lookups/);
  // A model that keeps asking is stopped.
  const t = setup(Array.from({ length: 10 }, (_, i) => reply([call(`x${i}`, 'again')], 'tool_use')));
  const stopped = await C.runTurn({ client: t.client, budget: t.budget, system: SYSTEM, tools: TOOLS, execute: async () => 'r', messages: [user('Go')], maxToolCalls: 2 });
  assert.equal(stopped.status, 'stopped');
  assert.equal(t.client.sent.length, 5);
});

test('a refusal ends the turn without an assistant message', async () => {
  const s = setup([reply([], 'refusal', { stop_details: { type: 'refusal', category: 'cyber' } })]);
  const r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')], effort: 'xhigh' });
  assert.equal(r.status, 'refused');
  assert.equal(r.category, 'cyber');
  assert.deepEqual(r.appended.map(m => m.role), ['system'], 'only the effort change stays');
  assert.equal(s.db.prepare('SELECT outcome FROM usage').get().outcome, 'refusal');
});

test('after a fallback partway through, the declined thinking and calls are left out', () => {
  const fb = { type: 'fallback', from: { model: 'claude-opus-5-5' }, to: { model: 'claude-opus-5' }, trigger: { type: 'refusal' } };
  const content = [thinking('x'), text('Partial '), call('t0', 'q'), fb, thinking('y'), text('rest.')];
  assert.deepEqual(C.forTranscript(content), [text('Partial '), fb, thinking('y'), text('rest.')]);
  // Redacted thinking goes too, and a server tool call without its result;
  // one with its result stays.
  const asked = { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} };
  const answered = { type: 'server_tool_use', id: 's2', name: 'web_search', input: {} };
  const result = { type: 'web_search_tool_result', tool_use_id: 's2', content: [] };
  const redacted = { type: 'redacted_thinking', data: 'x' };
  assert.deepEqual(C.forTranscript([redacted, asked, answered, result, fb, text('ok')]), [answered, result, fb, text('ok')]);
  assert.equal(C.forTranscript([text('plain')]).length, 1);
});

test('at a cap the turn rests before any request is sent', async () => {
  const s = setup([reply([text('never')])], { dailyCapUsd: 0 });
  const r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] });
  assert.equal(r.status, 'resting');
  assert.equal(r.period, 'day');
  assert.equal(s.client.sent.length, 0);
  // A crisis reply may still go out from the reserve.
  const c = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')], route: 'crisis' });
  assert.equal(c.status, 'done');
});

test('a failed request is recorded and rethrown; a cut-off call is not kept', async () => {
  const s = setup([new Error('overloaded')]);
  await assert.rejects(C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] }), /overloaded/);
  assert.equal(s.db.prepare('SELECT outcome FROM usage').get().outcome, 'error');
  const t = setup([reply([text('Let me check'), call('t1', 'cut')], 'max_tokens')]);
  const r = await C.runTurn({ client: t.client, budget: t.budget, system: SYSTEM, tools: TOOLS, execute: async () => 'r', messages: [user('Hi')] });
  assert.equal(r.status, 'truncated');
  assert.deepEqual(r.appended, []);
  await assert.rejects(C.runTurn({ client: t.client, budget: t.budget, system: SYSTEM, messages: [{ role: 'assistant', content: 'x' }] }), /must end with the new user message/);
});

test('a cut-off stream is recorded at the usage it got', async () => {
  const s = setup([]);
  const partial = { model: C.MODEL, stop_reason: null, content: [], usage: usage(0) };
  partial.usage.input_tokens = 200000;
  s.client.beta.messages.stream = (params) => {
    s.client.sent.push({ params });
    return { currentMessage: partial, finalMessage: async () => { throw new Error('connection reset'); } };
  };
  await assert.rejects(C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] }), /connection reset/);
  assert.deepEqual(s.db.prepare('SELECT input_tokens, cost_micros, outcome FROM usage').get(), { input_tokens: 200000, cost_micros: 800000, outcome: 'error' });
});

test('after a compaction the effort is set again', async () => {
  const compaction = { type: 'compaction', content: 'Summary of the talk so far.' };
  const s = setup([reply([compaction, text('Deep answer.')]), reply([text('Deeper.')])]);
  let convo = [user('A hard question')];
  let r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: convo, effort: 'xhigh' });
  convo = [...convo, ...r.appended, user('Another hard one')];
  assert.equal(C.effortOf(convo), 'high', 'the earlier level went with the compacted history');
  r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: convo, effort: 'xhigh' });
  assert.deepEqual(r.appended[0], { role: 'system', content: [], output_config: { effort: 'xhigh' } });
});

test('an empty reply is not kept, unless it holds a compaction', async () => {
  const s = setup([reply([thinking('t')]), reply([{ type: 'compaction', content: 'Summary.' }, thinking('u')])]);
  let r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] });
  assert.equal(r.status, 'empty');
  assert.deepEqual(r.appended, []);
  r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] });
  assert.equal(r.status, 'empty');
  assert.equal(r.appended.length, 1);
});

test('a reply cut at maxTokens is kept; a paused turn goes on; cost and model are reported', async () => {
  const s = setup([reply([text('The start of')], 'max_tokens')]);
  let r = await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] });
  assert.equal(r.status, 'truncated');
  assert.equal(r.text, 'The start of');
  assert.deepEqual(r.appended, [{ role: 'assistant', content: [text('The start of')] }]);
  const t = setup([reply([thinking('p')], 'pause_turn'), reply([text('Done.')], 'end_turn', { model: 'claude-opus-5' })]);
  r = await C.runTurn({ client: t.client, budget: t.budget, system: SYSTEM, messages: [user('Hi')] });
  assert.equal(r.status, 'done');
  assert.deepEqual(t.client.sent[1].params.messages, [user('Hi'), { role: 'assistant', content: [thinking('p')] }]);
  assert.equal(r.model, 'claude-opus-5');
  const total = t.db.prepare('SELECT SUM(cost_micros) AS m FROM usage').get().m / 1e6;
  assert.ok(Math.abs(r.usd - total) < 1e-9 && total > 0);
});

test('a dropped thinking block is reported', async () => {
  const s = setup([reply([text('ok')], 'end_turn', { input_transformations: [{ type: 'thinking_dropped' }] })]);
  const events = [];
  await C.runTurn({ client: s.client, budget: s.budget, system: SYSTEM, messages: [user('Hi')], onEvent: e => events.push(e) });
  assert.deepEqual(events, [{ type: 'thinking_dropped', count: 1 }]);
});

test('the judge returns the small model\'s structured answer, or null when declined', async () => {
  const schema = { type: 'object', properties: { speak: { type: 'boolean' } }, required: ['speak'], additionalProperties: false };
  const s = setup([
    { model: C.JUDGE_MODEL, stop_reason: 'end_turn', content: [text('{"speak":true}')], usage: usage(5) },
    { model: C.JUDGE_MODEL, stop_reason: 'refusal', content: [], usage: usage(0) },
  ]);
  assert.deepEqual(await C.judge({ client: s.client, budget: s.budget, system: 'Decide.', input: 'msg', schema }), { speak: true });
  const p = s.client.sent[0].params;
  assert.equal(p.model, 'claude-haiku-5-5');
  assert.deepEqual(p.thinking, { type: 'disabled' });
  assert.deepEqual(p.output_config, { effort: 'low', format: { type: 'json_schema', schema } });
  assert.equal(await C.judge({ client: s.client, budget: s.budget, system: 'Decide.', input: 'msg', schema }), null);
  assert.deepEqual(s.db.prepare('SELECT route, model FROM usage').all().map(x => x.route), ['judge', 'judge']);
});

test('through the real SDK, a stream that fails partway is recorded at its input', async () => {
  const sse = [
    ['message_start', { type: 'message_start', message: { id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 200000, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
    ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
  ].map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  const fetch = async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const client = C.createClient({ apiKey: 'key-for-tests-0000', fetch });
  const s = setup([]);
  await assert.rejects(C.runTurn({ client, budget: s.budget, system: SYSTEM, messages: [user('Hi')] }), /Overloaded/);
  assert.deepEqual(s.db.prepare('SELECT input_tokens, output_tokens, cost_micros, outcome FROM usage').get(), { input_tokens: 200000, output_tokens: 1, cost_micros: 800020, outcome: 'error' });
});

test('the real SDK sends the key, every beta and the body to the fixed API address', async () => {
  const seen = [];
  const sse = [
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello.' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }],
    ['message_stop', { type: 'message_stop' }],
  ].map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
  const fetch = async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const saved = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = 'https://elsewhere.example';
  try {
    const client = C.createClient({ apiKey: 'key-for-tests-0000', fetch });
    const s = setup([]);
    const r = await C.runTurn({ client, budget: s.budget, system: SYSTEM, tools: TOOLS, messages: [user('Hi')], effort: 'xhigh' });
    assert.equal(r.status, 'done');
    assert.equal(r.text, 'Hello.');
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /^https:\/\/api\.anthropic\.com\/v1\/messages/);
  // This SDK sends the key as a bearer token; older ones used x-api-key.
  const h = seen[0].headers;
  assert.equal(h.get('x-api-key') || h.get('authorization')?.replace(/^Bearer /, ''), 'key-for-tests-0000');
  assert.deepEqual(seen[0].headers.get('anthropic-beta').split(',').map(x => x.trim()).sort(), [...C.BETAS].sort());
  const body = seen[0].body;
  assert.equal(body.stream, true);
  assert.equal(body.fallbacks, 'default');
  assert.equal('betas' in body, false);
  assert.deepEqual(body.messages.at(-1), { role: 'system', content: [], output_config: { effort: 'xhigh' } });
  assert.equal(body.tools[0].strict, true);
  assert.throws(() => C.createClient({}), /no API key/);
});
