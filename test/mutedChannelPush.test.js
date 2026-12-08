'use strict';

// A muted channel pushes nothing, pings included, unless the member lets
// @mentions through muted channels (preference mentions_through_mute):
// then a message that pings them reaches their browser (web push) and
// their phone (FCM), and every other message still does not. A muted DM
// stays quiet either way. The real push sender runs here with web-push
// stubbed out and the FCM relay's fetch captured, so nothing connects.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-muted-push-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'muted-push-secret';
// The device below has a 127.0.0.1 endpoint; the stub means nothing connects.
process.env.HAVEN_ALLOW_PRIVATE_CALLBACKS = 'true';
process.env.FCM_RELAY_URL = 'https://relay.invalid/sendPush';
process.env.FCM_PUSH_KEY = 'muted-push-test';
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.HAVEN_DATABASE_URL;
const { Server } = require('socket.io');
const webpush = require('web-push');
const fcm = require('../src/fcm');
const db = require('../src/database').initDatabase();
fcm.setFcmHideContent(false);
fcm.initFcm(DATA);

// The socket layer starts its sweeps; stop them so the file can exit.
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
let n = 0;
// A room bob has muted.
function mutedRoom({ isDm = 0 } = {}) {
  const code = `muted${String(++n).padStart(3, '0')}`;
  const id = db.prepare('INSERT INTO channels (name, code, is_dm) VALUES (?, ?, ?)').run(isDm ? 'DM' : 'memes', code, isDm).lastInsertRowid;
  for (const m of [alice, bob]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, m);
  db.prepare('INSERT INTO user_channel_prefs (user_id, channel_code, muted) VALUES (?, ?, 1)').run(bob, code);
  return { id, code };
}
const letThrough = (on) => db.prepare("INSERT OR REPLACE INTO user_preferences (user_id, key, value) VALUES (?, 'mentions_through_mute', ?)").run(bob, on ? 'true' : 'false');

// What bob's browser and phone get for alice's message.
async function pushesFor(t, room, content, pushOpts) {
  const web = [];
  const relayed = [];
  t.mock.method(webpush, 'sendNotification', async (sub, payload) => { web.push(JSON.parse(payload)); return { statusCode: 201 }; });
  const fetchReal = global.fetch;
  global.fetch = async (url, init) => {
    relayed.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ success: 1, failure: 0, failedTokens: [] }) };
  };
  try {
    runtime.sendPushNotifications(room.id, room.code, 'memes', alice, 'alice', content, pushOpts);
    // Long enough for both to arrive when they are sent at all.
    for (let i = 0; i < 25 && !(web.length && relayed.length); i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    global.fetch = fetchReal;
  }
  return { web: web.length, fcm: relayed.length };
}

test('off: a muted channel pushes nothing, not even a mention', async (t) => {
  letThrough(false);
  assert.deepEqual(await pushesFor(t, mutedRoom(), 'hey @bob look'), { web: 0, fcm: 0 });
});

test('on: a mention in a muted channel reaches the browser and the phone', async (t) => {
  letThrough(true);
  assert.deepEqual(await pushesFor(t, mutedRoom(), 'hey @bob look'), { web: 1, fcm: 1 });
});

test('on: @everyone and a reply to you come through as well', async (t) => {
  letThrough(true);
  assert.deepEqual(await pushesFor(t, mutedRoom(), '@everyone meeting'), { web: 1, fcm: 1 });
  assert.deepEqual(await pushesFor(t, mutedRoom(), 'sounds good', { replyToUserId: bob }), { web: 1, fcm: 1 });
});

test('on: an ordinary message in a muted channel still pushes nothing', async (t) => {
  letThrough(true);
  assert.deepEqual(await pushesFor(t, mutedRoom(), 'just chatting'), { web: 0, fcm: 0 });
});

test('on: a muted DM pushes nothing, even for a mention', async (t) => {
  letThrough(true);
  assert.deepEqual(await pushesFor(t, mutedRoom({ isDm: 1 }), 'psst @bob'), { web: 0, fcm: 0 });
});
