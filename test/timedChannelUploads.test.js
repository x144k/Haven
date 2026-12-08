'use strict';

// A channel that goes on a timer takes its files with it, as deleting it by
// hand does (#5487). An empty temporary voice channel, an expired temporary
// channel and an auto-clear channel used to drop their messages and leave
// every file those messages attached in uploads/, still served at its URL.
//
//   node --test test/timedChannelUploads.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-timed-uploads-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'timed-uploads-test-secret';
delete process.env.HAVEN_DATABASE_URL;

const { Server } = require('socket.io');
const { initDatabase } = require('../src/database');
const { UPLOADS_DIR, DELETED_ATTACHMENTS_DIR } = require('../src/paths');
const { createTempChannelDeleteCallback } = require('../src/channelRotation');

const db = initDatabase();
const user = db.prepare("INSERT INTO users (username, password_hash) VALUES ('poster', 'x')").run().lastInsertRowid;

let made = 0;
function channel(columns = {}) {
  const names = ['name', 'code', ...Object.keys(columns)];
  const values = [`timed-${++made}`, (0x20000000 + made).toString(16), ...Object.values(columns)];
  return db.prepare(`INSERT INTO channels (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...values).lastInsertRowid;
}
// A message in `channelId` that attaches a new file of the poster's own.
function post(channelId, { archived = 0 } = {}) {
  const rel = `timed-${++made}.png`;
  fs.writeFileSync(path.join(UPLOADS_DIR, rel), 'x');
  db.prepare("INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, ?, 1, 'channel')").run(rel, user);
  db.prepare('INSERT INTO messages (channel_id, user_id, content, is_archived) VALUES (?, ?, ?, ?)').run(channelId, user, `/uploads/${rel}`, archived);
  return rel;
}
const served = (rel) => fs.existsSync(path.join(UPLOADS_DIR, rel));
const held = (rel) => fs.existsSync(path.join(DELETED_ATTACHMENTS_DIR, rel));
const room = { emit() {}, to: () => room };
function emptyTempChannelTimer(channelId) {
  return createTempChannelDeleteCallback({
    db, io: { emit() {}, to: () => room },
    state: { voiceUsers: new Map(), pendingTempDelete: new Map() },
    channelId, log: () => {},
  });
}

test.after(() => {
  // Windows will not delete the folder while the database is open.
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('an empty temporary voice channel takes its files with it', async () => {
  const ch = channel({ is_temp_voice: 1 });
  const rel = post(ch);
  assert.equal(emptyTempChannelTimer(ch)(), true);
  await nextTurn();
  assert.equal(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(ch), undefined);
  assert.equal(served(rel), false);
  assert.equal(held(rel), true);
});

test('a temporary voice channel kept for a protected message frees the files of the rest', async () => {
  const ch = channel({ is_temp_voice: 1 });
  const kept = post(ch, { archived: 1 });
  const gone = post(ch);
  assert.equal(emptyTempChannelTimer(ch)(), false);
  await nextTurn();
  assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(ch));
  assert.equal(served(kept), true);
  assert.equal(served(gone), false);
  assert.equal(held(gone), true);
});

test('the expiry sweep frees the files of every channel it deletes or clears', async (t) => {
  const past = new Date(Date.now() - 60000).toISOString();
  const expired = channel({ expires_at: past });
  const cleared = channel({ expires_at: past, auto_delete_mode: 'clear', auto_delete_interval_hours: 24 });
  const protectedOne = channel({ expires_at: past });
  const files = {
    expired: post(expired),
    cleared: post(cleared),
    beside: post(protectedOne),
    protected: post(protectedOne, { archived: 1 }),
  };

  // The sweep is one of the timers the socket handlers start; take it from
  // there and run it once instead of waiting a minute.
  const native = global.setInterval;
  const timers = [];
  const sweeps = [];
  const mock = t.mock.method(global, 'setInterval', (fn, ...args) => {
    sweeps.push(fn);
    const timer = native(fn, ...args);
    timers.push(timer);
    return timer;
  });
  const io = new Server();
  try {
    require('../src/socketHandlers').setupSocketHandlers(io, db, { isIpBanned: () => false });
  } finally {
    mock.mock.restore();
  }
  t.after(() => {
    for (const timer of timers) clearInterval(timer);
    io.removeAllListeners();
  });
  const sweep = sweeps.find(fn => String(fn).includes('auto_delete_mode'));
  assert.ok(sweep, 'found the expiry sweep');
  sweep();
  await nextTurn();

  assert.equal(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(expired), undefined);
  assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(cleared));
  assert.ok(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(protectedOne));
  for (const rel of [files.expired, files.cleared, files.beside]) {
    assert.equal(served(rel), false, rel);
    assert.equal(held(rel), true, rel);
  }
  assert.equal(served(files.protected), true);
});
