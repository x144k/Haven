'use strict';

// A push for a DM is titled by its sender. Every 1:1 DM is named "DM", so
// the title used to read "alice in #DM". A group DM keeps its name, without
// a channel's #, and a channel's push is unchanged. The real push sender
// runs here with web-push stubbed out and the FCM relay's fetch captured,
// so nothing connects.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-push-title-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'push-title-secret';
// The device below has a 127.0.0.1 endpoint; the stub means nothing connects.
process.env.HAVEN_ALLOW_PRIVATE_CALLBACKS = 'true';
process.env.FCM_RELAY_URL = 'https://relay.invalid/sendPush';
process.env.FCM_PUSH_KEY = 'push-title-test';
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
const carol = user('carol');
db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, 'https://127.0.0.1/push/bob', 'key', 'auth')").run(bob);
db.prepare("INSERT INTO fcm_tokens (user_id, token) VALUES (?, 'bob-phone')").run(bob);
function room(name, code, { isDm = 0, isGroup = 0, members }) {
  const id = db.prepare('INSERT INTO channels (name, code, is_dm, is_group) VALUES (?, ?, ?, ?)').run(name, code, isDm, isGroup).lastInsertRowid;
  for (const m of members) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, m);
  return id;
}

// The titles bob's browser (web push) and phone (FCM) get for alice's message.
async function titlesFor(t, channelId, code, channelName) {
  const web = [];
  const relayed = [];
  t.mock.method(webpush, 'sendNotification', async (sub, payload) => { web.push(JSON.parse(payload)); return { statusCode: 201 }; });
  const fetchReal = global.fetch;
  global.fetch = async (url, init) => {
    relayed.push(JSON.parse(init.body));
    return { ok: true, json: async () => ({ success: 1, failure: 0, failedTokens: [] }) };
  };
  try {
    runtime.sendPushNotifications(channelId, code, channelName, alice, 'alice', 'hi bob');
    for (let i = 0; i < 50 && !(web.length && relayed.length); i++) await new Promise((r) => setTimeout(r, 20));
  } finally {
    global.fetch = fetchReal;
  }
  assert.equal(web.length, 1, 'bob\'s browser is pushed');
  assert.equal(relayed.length, 1, 'bob\'s phone is pushed');
  assert.deepEqual(relayed[0].tokens, ['bob-phone']);
  return { web: web[0].title, fcm: relayed[0].title };
}

test('a channel\'s push names the sender and the channel', async (t) => {
  const id = room('general', 'aaaa1111', { members: [alice, bob] });
  assert.deepEqual(await titlesFor(t, id, 'aaaa1111', 'general'), { web: 'alice in #general', fcm: 'alice in #general' });
});

test('a 1:1 DM\'s push is titled by the sender alone', async (t) => {
  const id = room('DM', 'bbbb2222', { isDm: 1, members: [alice, bob] });
  assert.deepEqual(await titlesFor(t, id, 'bbbb2222', 'DM'), { web: 'alice', fcm: 'alice' });
});

test('a group DM\'s push names the sender and the group, without a #', async (t) => {
  const id = room('Weekend plans', 'cccc3333', { isDm: 1, isGroup: 1, members: [alice, bob, carol] });
  assert.deepEqual(await titlesFor(t, id, 'cccc3333', 'Weekend plans'), { web: 'alice in Weekend plans', fcm: 'alice in Weekend plans' });
});
