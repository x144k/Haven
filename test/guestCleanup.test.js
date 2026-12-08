'use strict';

// Guest accounts (#5381) used to be deleted only by the socket disconnect
// handler, so a guest who never connected, or was online when the server
// stopped, could keep its row and its name forever. The sweep removes those
// once they are 12 hours old, the life of a guest-login token, at startup and
// then hourly.
//
//   node --test test/guestCleanup.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-guest-cleanup-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'guest-cleanup-secret';
delete process.env.HAVEN_DATABASE_URL;

const { Server } = require('socket.io');
const { initDatabase } = require('../src/database');
const { sweepGuests } = require('../src/guestCleanup');

const db = initDatabase();
const account = (name, { guest = true, hoursAgo = 0 } = {}) => db.prepare(
  `INSERT INTO users (username, password_hash, is_guest, created_at) VALUES (?, 'x', ?, datetime('now', ?))`
).run(name, guest ? 1 : 0, `-${hoursAgo} hours`).lastInsertRowid;
const exists = (id) => !!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id);
const channel = db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('lobby', 'gclobby1', NULL)").run().lastInsertRowid;

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
});

test('a guest who never connected is gone once its token has run out, and its name is free', () => {
  const ghost = account('gc_ghost', { hoursAgo: 13 });
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel, ghost);
  const removed = sweepGuests(db, new Set());
  assert.deepEqual(removed.map((g) => g.id), [ghost]);
  assert.equal(exists(ghost), false);
  assert.equal(db.prepare('SELECT 1 FROM channel_members WHERE user_id = ?').get(ghost), undefined);
  assert.ok(account('gc_ghost'), 'the username can be taken again');
});

test('the sweep keeps a guest still online, one whose token may yet connect, and members', () => {
  const online = account('gc_online', { hoursAgo: 20 });
  const fresh = account('gc_fresh', { hoursAgo: 1 });
  const member = account('gc_member', { guest: false, hoursAgo: 100 });
  sweepGuests(db, new Set([online]));
  assert.equal(exists(online), true);
  assert.equal(exists(fresh), true);
  assert.equal(exists(member), true);
});

test("a swept guest's protected message stays, unattributed", () => {
  const guest = account('gc_protect', { hoursAgo: 13 });
  const msg = db.prepare("INSERT INTO messages (channel_id, user_id, content, is_archived) VALUES (?, ?, 'keep me', 1)").run(channel, guest).lastInsertRowid;
  sweepGuests(db, new Set());
  assert.equal(exists(guest), false);
  assert.deepEqual({ ...db.prepare('SELECT user_id, content FROM messages WHERE id = ?').get(msg) }, { user_id: null, content: 'keep me' });
});

test('the socket layer sweeps at startup, before anyone can connect', (t) => {
  const ghost = account('gc_restart', { hoursAgo: 13 });
  const fresh = account('gc_restart_new', { hoursAgo: 0 });
  const timers = [];
  const originalInterval = global.setInterval;
  const intervalMock = t.mock.method(global, 'setInterval', (...args) => {
    const timer = originalInterval(...args);
    timers.push(timer);
    return timer;
  });
  const io = new Server();
  try {
    require('../src/socketHandlers').setupSocketHandlers(io, db, { isIpBanned: () => false });
  } finally {
    intervalMock.mock.restore();
    for (const timer of timers) clearInterval(timer);
    io.removeAllListeners();
  }
  assert.equal(exists(ghost), false);
  assert.equal(exists(fresh), true);
});
