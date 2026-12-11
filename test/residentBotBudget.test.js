'use strict';

// The resident bot's spending (src/residentBot/budget.js): each request
// priced from the usage the API returns, written to the shelf's ledger,
// and the daily and monthly caps that stop requests.
//
//   node --test test/residentBotBudget.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { openShelf } = require('../src/residentBot/shelf');
const B = require('../src/residentBot/budget');

const usage = (o = {}) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null, iterations: null, ...o });
const msg = (model, u, stop = 'end_turn') => ({ model, stop_reason: stop, usage: usage(u) });

test('a reply is priced from its input, output, cache reads and both kinds of cache write', () => {
  const p = B.priceMessage(msg('claude-opus-5-5', {
    input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 20000, cache_creation_input_tokens: 3000,
    cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
  }));
  // 1000*4 + 2000*20 + 20000*0.2 + 1000*4*1.25 + 2000*4*2 millionths of a dollar
  assert.equal(p.micros, 4000 + 40000 + 4000 + 5000 + 16000);
  assert.deepEqual([p.input, p.output, p.cacheRead, p.cacheWrite], [1000, 2000, 20000, 3000]);
  // Writes with no split are priced as one-hour writes, the dearer kind.
  assert.equal(B.priceMessage(msg('claude-opus-5-5', { cache_creation_input_tokens: 1000 })).micros, 8000);
});

test('the judge model has long-prompt prices past 100,000 tokens, cached ones included', () => {
  assert.equal(B.priceMessage(msg('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 100 })).micros, 100 + 50);
  assert.equal(B.priceMessage(msg('claude-haiku-5-5', { input_tokens: 100001, output_tokens: 100 })).micros, Math.round(100001 * 0.5 + 100 * 2.5));
  assert.equal(B.priceMessage(msg('claude-haiku-5-5', { input_tokens: 1000, cache_read_input_tokens: 100000, output_tokens: 100 })).micros,
    Math.round(1000 * 0.5 + 100000 * 0.05 + 100 * 2.5), 'cache reads count toward the prompt');
  assert.equal(B.priceMessage(msg('claude-haiku-5-5', { input_tokens: 99000, cache_creation_input_tokens: 1000, output_tokens: 100 })).micros,
    Math.round(99000 * 0.1 + 1000 * 0.1 * 2 + 100 * 0.5), 'exactly 100,000 is still the short-prompt price');
});

test('US-only inference costs 1.1 times as much', () => {
  const m = (geo) => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { ...usage({ input_tokens: 1000, output_tokens: 1000 }), inference_geo: geo } });
  assert.equal(B.priceMessage(m('global')).micros, 24000);
  assert.equal(B.priceMessage(m(null)).micros, 24000);
  assert.equal(B.priceMessage(m('us')).micros, 26400);
});

test('each attempt in usage.iterations is priced at the model that ran it', () => {
  const m = {
    model: 'claude-opus-5', stop_reason: 'end_turn',
    usage: usage({
      input_tokens: 10, output_tokens: 10,
      iterations: [
        { type: 'message', model: null, input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
        { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
        { type: 'compaction', input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cache_creation: null },
      ],
    }),
  };
  // The refused attempt and the compaction are at the requested model's prices.
  assert.equal(B.priceMessage(m, 'claude-opus-5-5').micros, 1000 * 4 + (1000 * 5 + 500 * 25) + (2000 * 4 + 100 * 20));
});

test('a model missing from the price table is priced high and reported', () => {
  const p = B.priceMessage(msg('claude-someday-9', { input_tokens: 1000, output_tokens: 1000 }));
  assert.deepEqual(p.unpriced, ['claude-someday-9']);
  assert.equal(p.micros, 1000 * 5 + 1000 * 25);
  assert.equal(B.priceMessage(null).micros, 0);
});

function clock(iso) {
  const c = { t: new Date(iso) };
  c.now = () => new Date(c.t);
  return c;
}

test('caps stop requests for the rest of the UTC day or month', () => {
  const db = openShelf(':memory:');
  const c = clock('2026-12-11T23:30:00Z');
  const b = B.createBudget(db, { dailyCapUsd: 1, monthlyCapUsd: 1.5, now: c.now });
  assert.equal(b.check('reply').ok, true);
  // 0.9 dollars: 45,000 output tokens on the reply model.
  b.record({ route: 'reply', effort: 'high', message: msg('claude-opus-5-5', { output_tokens: 45000 }), conversation: 'room-1' });
  assert.equal(b.check('reply').ok, true);
  b.record({ route: 'reply', effort: 'xhigh', message: msg('claude-opus-5-5', { output_tokens: 5000 }) });
  const stopped = b.check('reply');
  assert.equal(stopped.ok, false);
  assert.equal(stopped.period, 'day');
  assert.equal(stopped.day, 1);
  // Past midnight UTC the day starts over; the month carries on.
  c.t = new Date('2026-12-12T00:00:01Z');
  assert.equal(b.check('reply').ok, true);
  b.record({ route: 'judge', message: msg('claude-opus-5-5', { output_tokens: 30000 }) });
  assert.equal(b.check('judge').period, 'month');
  c.t = new Date('2027-01-01T00:00:00Z');
  assert.equal(b.check('judge').ok, true);
  const rows = db.prepare('SELECT at, route, model, effort, output_tokens, cost_micros, outcome, conversation FROM usage ORDER BY id').all();
  assert.deepEqual(rows[0], { at: '2026-12-11 23:30:00', route: 'reply', model: 'claude-opus-5-5', effort: 'high', output_tokens: 45000, cost_micros: 900000, outcome: 'end_turn', conversation: 'room-1' });
  assert.equal(rows.length, 3);
});

test('a crisis reply may draw the reserve beyond the monthly cap too', () => {
  const db = openShelf(':memory:');
  const b = B.createBudget(db, { dailyCapUsd: 100, monthlyCapUsd: 1, reserveUsd: 0.5, now: clock('2026-12-11T10:00:00Z').now });
  b.record({ route: 'reply', message: msg('claude-opus-5-5', { output_tokens: 60000 }) });
  assert.equal(b.check('reply').period, 'month');
  assert.equal(b.check('crisis').ok, true);
});

test('a crisis reply may draw the reserve beyond a cap', () => {
  const db = openShelf(':memory:');
  const b = B.createBudget(db, { dailyCapUsd: 1, reserveUsd: 0.5, now: clock('2026-12-11T10:00:00Z').now });
  b.record({ route: 'reply', message: msg('claude-opus-5-5', { output_tokens: 60000 }) });
  assert.equal(b.check('reply').ok, false);
  assert.equal(b.check('crisis').ok, true);
  b.record({ route: 'crisis', message: msg('claude-opus-5-5', { output_tokens: 15000 }) });
  assert.equal(b.check('crisis').ok, false);
});

test('a warning at 80% and a cap event fire once as spending crosses them', () => {
  const db = openShelf(':memory:');
  const events = [];
  const b = B.createBudget(db, { dailyCapUsd: 1, monthlyCapUsd: 100, now: clock('2026-12-11T10:00:00Z').now, onEvent: e => events.push(e) });
  const spend = (dollars) => b.record({ route: 'reply', message: msg('claude-opus-5-5', { output_tokens: dollars * 50000 }) });
  spend(0.5);
  assert.deepEqual(events, []);
  spend(0.4);
  assert.deepEqual(events.map(e => [e.type, e.period]), [['warning', 'day']]);
  spend(0.05);
  assert.equal(events.length, 1, 'no second warning');
  spend(0.1);
  assert.deepEqual(events.map(e => [e.type, e.period]), [['warning', 'day'], ['cap', 'day']]);
  b.record({ route: 'reply', message: msg('claude-later-1', { output_tokens: 1 }) });
  assert.deepEqual(events.at(-1), { type: 'unpriced', model: 'claude-later-1' });
});

test('a failed request is recorded at no cost; bad settings and routes are refused', () => {
  const db = openShelf(':memory:');
  const b = B.createBudget(db, { now: clock('2026-12-11T10:00:00Z').now });
  assert.equal(b.record({ route: 'reply', requestModel: 'claude-opus-5-5', outcome: 'error' }).usd, 0);
  assert.deepEqual(db.prepare('SELECT model, outcome, cost_micros FROM usage').get(), { model: 'claude-opus-5-5', outcome: 'error', cost_micros: 0 });
  assert.throws(() => b.check('chat'), /unknown route/);
  assert.throws(() => B.createBudget(db, { dailyCapUsd: -1 }), /dailyCapUsd/);
  assert.throws(() => B.createBudget(db, { warnAt: 1 }), /warnAt/);
});
