'use strict';

// Notify user of reply, turned off, must hold for a reply sent while the
// connection was down. socket.io-client sends what it queued offline as
// soon as it reconnects, before any 'connect' handler can emit
// 'reply-ping', so the setting travels in the handshake instead.
//
// No port is opened: the client module runs against a fake socket and the
// server's real auth middleware is called directly.
//
//   node --test test/replyPingHandshake.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-reply-ping-handshake-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'reply-ping-handshake-secret';
delete process.env.HAVEN_DATABASE_URL;

test.after(() => {
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* temp dir */ }
});

test('the toggle updates the handshake that every reconnect sends', async (t) => {
  const stored = new Map();
  globalThis.localStorage = {
    getItem: (k) => (stored.has(k) ? stored.get(k) : null),
    setItem: (k, v) => stored.set(k, String(v)),
    removeItem: (k) => stored.delete(k),
  };
  globalThis.document = { querySelectorAll: () => [] };
  globalThis.t = (key) => key;
  t.after(() => { delete globalThis.localStorage; delete globalThis.document; delete globalThis.t; });

  const M = (await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'modules', 'app-reply-ping.js')).href)).default;
  const emitted = [];
  const app = Object.assign({ socket: { auth: { token: 'tok' }, emit: (...args) => emitted.push(args) } }, M);

  app._setReplyPing(false);
  assert.equal(app.socket.auth.replyPing, false);
  assert.equal(app.socket.auth.token, 'tok', 'the token stays');
  assert.deepEqual(emitted.at(-1), ['reply-ping', { on: false }], 'a live toggle is still sent at once');

  app._setReplyPing(true);
  assert.equal(app.socket.auth.replyPing, true);
});

test('the server knows the setting before the first message on a connection', async (t) => {
  const jwt = require('jsonwebtoken');
  const { Server } = require('socket.io');
  const database = require('../src/database');
  const db = database.initDatabase();
  t.after(() => db.close());
  const id = db.prepare("INSERT INTO users (username, password_hash) VALUES ('alice', 'x')").run().lastInsertRowid;

  const gateway = new Server();
  const gates = [];
  t.mock.method(gateway, 'use', (fn) => { gates.push(fn); return gateway; });
  const timers = [];
  const setInt = global.setInterval;
  const timerMock = t.mock.method(global, 'setInterval', (...args) => { const tm = setInt(...args); timers.push(tm); return tm; });
  try {
    require('../src/socketHandlers').setupSocketHandlers(gateway, db, { isIpBanned: () => false });
  } finally {
    timerMock.mock.restore();
  }
  t.after(() => { for (const tm of timers) clearInterval(tm); gateway.removeAllListeners(); });

  const auth = gates[gates.length - 1];
  const token = jwt.sign({ id, username: 'alice', pwv: 1 }, process.env.JWT_SECRET);
  const connect = async (extra) => {
    const socket = { handshake: { auth: { token, ...extra }, address: '127.0.0.1', headers: {} } };
    const error = await new Promise((resolve) => auth(socket, resolve));
    assert.equal(error, undefined);
    return socket;
  };

  assert.equal((await connect({ replyPing: false })).replyPing, false, 'turned off in the handshake');
  assert.equal((await connect({ replyPing: true })).replyPing, true);
  assert.equal((await connect({})).replyPing, true, 'an older client without the field keeps the default');
});
