'use strict';

// Only @mentions for a channel, the member's own choice, kept on the
// account (user_channel_prefs.muted = 2): the channel prefs routes save and
// list it, and the push sender then sends that member only what pings
// them, on the browser (web push) and the phone (FCM). The real routes,
// database and push sender run here with web-push stubbed out and the FCM
// relay's fetch captured, so nothing listens or connects.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-mentions-level-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'mentions-level-secret';
// The device below has a 127.0.0.1 endpoint; the stub means nothing connects.
process.env.HAVEN_ALLOW_PRIVATE_CALLBACKS = 'true';
process.env.FCM_RELAY_URL = 'https://relay.invalid/sendPush';
process.env.FCM_PUSH_KEY = 'mentions-level-test';
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.HAVEN_DATABASE_URL;
const { Server } = require('socket.io');
const webpush = require('web-push');
const fcm = require('../src/fcm');
const db = require('../src/database').initDatabase();
fcm.setFcmHideContent(false);
fcm.initFcm(DATA);

const timers = [];
const setIntervalReal = global.setInterval;
global.setInterval = (...args) => { const timer = setIntervalReal(...args); timers.push(timer); return timer; };
let runtime;
try {
  runtime = require('../src/socketHandlers').setupSocketHandlers(new Server(), db, { isIpBanned: () => false });
} finally {
  global.setInterval = setIntervalReal;
}
test.after(() => {
  for (const timer of timers) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const user = (name) => db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'x')").run(name).lastInsertRowid;
const alice = user('alice');
const bob = user('bob');
db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, 'https://127.0.0.1/push/bob', 'key', 'auth')").run(bob);
db.prepare("INSERT INTO fcm_tokens (user_id, token) VALUES (?, 'bob-phone')").run(bob);

// The channel prefs routes, called as Express would call them.
const routes = {};
const record = (method) => (route, ...handlers) => { routes[`${method} ${route}`] = handlers.at(-1); };
require('../src/routes/channel-prefs')({
  app: { get: record('GET'), post: record('POST'), put: record('PUT') },
  verifyToken: (token) => (token === 'bob-token' ? { id: bob, username: 'bob' } : null),
});
async function call(method, route, body) {
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(b) { this.body = b; return this; } };
  await routes[`${method} /api/user/channel-prefs${route}`]({ headers: { authorization: 'Bearer bob-token' }, body }, res);
  return res;
}
const levelOf = (code) => db.prepare('SELECT muted FROM user_channel_prefs WHERE user_id = ? AND channel_code = ?').get(bob, code)?.muted;

let n = 0;
function room({ isDm = 0, defaultNotify = 'all' } = {}) {
  const code = `level${String(++n).padStart(3, '0')}`;
  const id = db.prepare('INSERT INTO channels (name, code, is_dm, default_notify) VALUES (?, ?, ?, ?)').run(isDm ? 'DM' : 'memes', code, isDm, defaultNotify).lastInsertRowid;
  for (const m of [alice, bob]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, m);
  return { id, code };
}

// What bob's browser and phone get for alice's message.
async function pushesFor(t, r, content, pushOpts) {
  const web = [];
  const relayed = [];
  t.mock.method(webpush, 'sendNotification', async (sub, payload) => { web.push(JSON.parse(payload)); return { statusCode: 201 }; });
  const fetchReal = global.fetch;
  global.fetch = async (url, init) => {
    relayed.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ success: 1, failure: 0, failedTokens: [] }) };
  };
  try {
    runtime.sendPushNotifications(r.id, r.code, 'memes', alice, 'alice', content, pushOpts);
    for (let i = 0; i < 25 && !(web.length && relayed.length); i++) await new Promise((res) => setTimeout(res, 20));
  } finally {
    global.fetch = fetchReal;
  }
  return { web: web.length, fcm: relayed.length };
}

test('the routes save Only @mentions as its own level and list it apart from muted and every message', async () => {
  const r = room();
  assert.deepEqual((await call('POST', '/mute', { code: r.code, muted: 'mentions' })).body, { ok: true });
  assert.equal(levelOf(r.code), 2);
  await call('POST', '/mute', { code: 'muted001', muted: true });
  await call('POST', '/mute', { code: 'heard001', muted: false });
  assert.deepEqual((await call('GET', '')).body, { muted: ['muted001'], all: ['heard001'], mentions: [r.code] });
  // The bulk replace of the muted set leaves an Only @mentions choice alone.
  assert.deepEqual((await call('PUT', '/muted', { codes: ['muted002'] })).body, { ok: true, count: 1 });
  assert.equal(levelOf(r.code), 2);
  assert.deepEqual((await call('GET', '')).body, { muted: ['muted002'], all: ['heard001'], mentions: [r.code] });
  await call('POST', '/mute', { code: r.code, muted: false });
  assert.equal(levelOf(r.code), 0, 'back to every message');
});

test('Only @mentions pushes nothing for an ordinary message', async (t) => {
  const r = room();
  await call('POST', '/mute', { code: r.code, muted: 'mentions' });
  assert.deepEqual(await pushesFor(t, r, 'just chatting'), { web: 0, fcm: 0 });
  assert.deepEqual(await pushesFor(t, r, 'hi @bobby'), { web: 0, fcm: 0 }, 'someone else with a longer name');
});

test('Only @mentions pushes a mention, @everyone and a reply to you', async (t) => {
  const r = room();
  await call('POST', '/mute', { code: r.code, muted: 'mentions' });
  assert.deepEqual(await pushesFor(t, r, 'hey @bob look'), { web: 1, fcm: 1 });
  assert.deepEqual(await pushesFor(t, r, '@everyone meeting'), { web: 1, fcm: 1 });
  assert.deepEqual(await pushesFor(t, r, 'sounds good', { replyToUserId: bob }), { web: 1, fcm: 1 });
});

test('your own Only @mentions beats a channel muted by default, and needs no other setting', async (t) => {
  const r = room({ defaultNotify: 'muted' });
  assert.deepEqual(await pushesFor(t, r, 'hey @bob look'), { web: 0, fcm: 0 }, 'muted by default, a mention stays quiet');
  await call('POST', '/mute', { code: r.code, muted: 'mentions' });
  assert.deepEqual(await pushesFor(t, r, 'hey @bob look'), { web: 1, fcm: 1 });
  assert.deepEqual(await pushesFor(t, r, 'just chatting'), { web: 0, fcm: 0 });
});

test('a channel left on every message still pushes everything', async (t) => {
  const r = room();
  assert.deepEqual(await pushesFor(t, r, 'just chatting'), { web: 1, fcm: 1 });
});

test('Only @mentions on a DM changes nothing: every message there is pushed', async (t) => {
  const r = room({ isDm: 1 });
  db.prepare('INSERT INTO user_channel_prefs (user_id, channel_code, muted) VALUES (?, ?, 2)').run(bob, r.code);
  assert.deepEqual(await pushesFor(t, r, 'psst'), { web: 1, fcm: 1 });
});
