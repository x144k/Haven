'use strict';

// What the resident bot spends on the Claude API, and the caps that stop it.
//
// Every request is priced from the usage the API returns and written to the
// shelf's usage table: route, model, effort, token counts and cost, never
// any message text. Before each request the caller asks check(). Once a
// day's or a month's spending reaches its cap, requests stop until the
// period turns (days and months run in UTC), except crisis replies, which
// may draw a small reserve beyond the cap. A request already under way is
// not cut off, so a period can end a little over its cap: by at most the
// requests that were running when it was reached.

// US dollars per million tokens, list prices. Writing to the cache costs
// 1.25 times the input price for five minutes and 2 times for an hour;
// reading from it has its own price per model. A Haiku 5.5 prompt over
// 100,000 tokens is billed at its long-prompt prices.
const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, longOver: 100_000, long: { input: 0.5, output: 2.5, cacheRead: 0.05 } },
};
// A response served with US-only inference (usage.inference_geo "us") costs
// 1.1 times the list price. Any other geography but "global" is priced the
// same way until it has a price of its own.
const PINNED_GEO = 1.1;
// A model missing from the table (a fallback added later, say) is priced at
// the highest rates in it, so the caps err on the side of stopping early.
const UNKNOWN = {
  input: Math.max(...Object.values(PRICES).map(p => p.input)),
  output: Math.max(...Object.values(PRICES).map(p => p.output)),
  cacheRead: Math.max(...Object.values(PRICES).map(p => p.cacheRead)),
};

const ROUTES = ['reply', 'judge', 'crisis'];

function rates(model, promptTokens) {
  const p = PRICES[model];
  if (!p) return null;
  return p.long && promptTokens > p.longOver ? p.long : p;
}

// The billed attempts in one response. With a refusal fallback or a
// compaction the API lists each attempt in usage.iterations, and the top
// level then covers only the attempt that produced the message.
function attempts(message, requestModel) {
  const usage = message?.usage;
  if (!usage) return [];
  if (Array.isArray(usage.iterations) && usage.iterations.length) {
    return usage.iterations.map(it => ({ ...it, model: it.model || requestModel }));
  }
  return [{ ...usage, model: message.model || requestModel }];
}

// Cost of one response in millionths of a dollar, with its token counts.
function priceMessage(message, requestModel) {
  const out = { micros: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unpriced: [] };
  for (const a of attempts(message, requestModel)) {
    const input = a.input_tokens || 0;
    const output = a.output_tokens || 0;
    const read = a.cache_read_input_tokens || 0;
    const written = a.cache_creation_input_tokens || 0;
    // Without the split, count every cache write at the dearer one-hour rate.
    const hour = a.cache_creation ? (a.cache_creation.ephemeral_1h_input_tokens || 0) : written;
    const fiveMin = a.cache_creation ? (a.cache_creation.ephemeral_5m_input_tokens || 0) : 0;
    let r = rates(a.model, input + read + written);
    if (!r) { r = UNKNOWN; out.unpriced.push(a.model); }
    out.micros += input * r.input + output * r.output + read * r.cacheRead + fiveMin * r.input * 1.25 + hour * r.input * 2;
    out.input += input;
    out.output += output;
    out.cacheRead += read;
    out.cacheWrite += written;
  }
  const geo = message?.usage?.inference_geo;
  if (geo && geo !== 'global') out.micros *= PINNED_GEO;
  out.micros = Math.round(out.micros);
  return out;
}

// SQLite's own time form, as the rest of the shelf stores times.
function sqlTime(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function createBudget(db, { dailyCapUsd = 10, monthlyCapUsd = 180, warnAt = 0.8, reserveUsd = 1, now = () => new Date(), onEvent = () => {} } = {}) {
  for (const [name, v] of Object.entries({ dailyCapUsd, monthlyCapUsd, reserveUsd })) {
    if (!(Number.isFinite(v) && v >= 0)) throw new Error(`${name} must be a number of dollars, 0 or more`);
  }
  if (!(warnAt > 0 && warnAt < 1)) throw new Error('warnAt must be between 0 and 1');
  const sumSince = db.prepare('SELECT COALESCE(SUM(cost_micros), 0) AS m FROM usage WHERE at >= ?');
  const insert = db.prepare(`INSERT INTO usage (at, route, model, effort, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_micros, outcome, conversation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  function totals(at = now()) {
    const iso = at.toISOString();
    return {
      day: sumSince.get(`${iso.slice(0, 10)} 00:00:00`).m / 1e6,
      month: sumSince.get(`${iso.slice(0, 7)}-01 00:00:00`).m / 1e6,
      dayCap: dailyCapUsd,
      monthCap: monthlyCapUsd,
    };
  }

  // May a request on this route start now?
  function check(route) {
    if (!ROUTES.includes(route)) throw new Error(`unknown route "${route}"`);
    const t = totals();
    const extra = route === 'crisis' ? reserveUsd : 0;
    if (t.day >= dailyCapUsd + extra) return { ok: false, period: 'day', ...t };
    if (t.month >= monthlyCapUsd + extra) return { ok: false, period: 'month', ...t };
    return { ok: true, period: null, ...t };
  }

  // Writes one request to the ledger. message is the API's response, or
  // null for a request that failed before it was billed.
  function record({ route, effort = null, message = null, requestModel = null, outcome = null, conversation = null }) {
    if (!ROUTES.includes(route)) throw new Error(`unknown route "${route}"`);
    const at = now();
    const before = totals(at);
    const price = priceMessage(message, requestModel);
    insert.run(sqlTime(at), route, message?.model || requestModel, effort, price.input, price.output, price.cacheRead, price.cacheWrite,
      price.micros, outcome ?? message?.stop_reason ?? null, conversation === null ? null : String(conversation).slice(0, 200));
    const after = totals(at);
    for (const model of new Set(price.unpriced)) onEvent({ type: 'unpriced', model });
    for (const [period, cap] of [['day', dailyCapUsd], ['month', monthlyCapUsd]]) {
      if (before[period] < cap * warnAt && after[period] >= cap * warnAt && after[period] < cap) onEvent({ type: 'warning', period, spent: after[period], cap });
      if (before[period] < cap && after[period] >= cap) onEvent({ type: 'cap', period, spent: after[period], cap });
    }
    return { usd: price.micros / 1e6, ...after };
  }

  return { check, record, totals };
}

module.exports = { PRICES, ROUTES, priceMessage, createBudget };
