'use strict';

// Tapping a push notification with no Haven app window open opens the
// channel the push is about: public/sw.js opens the payload's url. The real
// push sender runs here with web-push stubbed out.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-push-link-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'push-link-secret';
// The device below has a 127.0.0.1 endpoint; the stub means nothing connects.
process.env.HAVEN_ALLOW_PRIVATE_CALLBACKS = 'true';
delete process.env.HAVEN_DATABASE_URL;
const { Server } = require('socket.io');
const webpush = require('web-push');
const db = require('../src/database').initDatabase();
test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('a push links to its channel', async (t) => {
  const sent = [];
  t.mock.method(webpush, 'sendNotification', async (sub, payload) => { sent.push(JSON.parse(payload)); return { statusCode: 201 }; });
  // The socket layer starts its sweeps; stop them so the file can exit.
  const timers = [];
  const setIntervalReal = global.setInterval;
  const timerMock = t.mock.method(global, 'setInterval', (...args) => { const timer = setIntervalReal(...args); timers.push(timer); return timer; });
  let runtime;
  try {
    runtime = require('../src/socketHandlers').setupSocketHandlers(new Server(), db, { isIpBanned: () => false });
  } finally {
    timerMock.mock.restore();
  }
  t.after(() => { for (const timer of timers) clearInterval(timer); });

  const user = (name) => db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'x')").run(name).lastInsertRowid;
  const alice = user('alice');
  const bob = user('bob');
  const room = db.prepare("INSERT INTO channels (name, code) VALUES ('room', 'abcd1234')").run().lastInsertRowid;
  for (const id of [alice, bob]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room, id);
  db.prepare("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, 'https://127.0.0.1/push/bob', 'key', 'auth')").run(bob);

  runtime.sendPushNotifications(room, 'abcd1234', 'room', alice, 'alice', 'hi bob');
  for (let i = 0; i < 50 && !sent.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1, 'bob is pushed');
  assert.equal(sent[0].url, '/app?channel=abcd1234');
});
