'use strict';

// A delete of many messages at once takes every file they attached with it.
// releasableUploads returns at most 200 files per call. The scrub of a
// spammer, deleting all your own messages, auto-cleanup and deleting a DM
// asked it once for all their files, and deleting a channel once per author
// for all that author's files, so past 200 the rest stayed in uploads/,
// still served, after the messages naming them were gone.
//
//   node --test test/releaseManyUploads.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-release-many-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'release-many-test-secret';

const { initDatabase } = require('../src/database');
const { UPLOADS_DIR, DELETED_ATTACHMENTS_DIR } = require('../src/paths');
const storage = require('../src/storage');
const { scrubUserMessages } = require('../src/scrubMessages');
const registerMessages = require('../src/socketHandlers/messages');
const registerChannels = require('../src/socketHandlers/channels');

const db = initDatabase();
const channel = db.prepare("INSERT INTO channels (name, code) VALUES ('many', 'abcd1234')").run().lastInsertRowid;

// `count` messages by a new member, each with one file of their own. The text
// of an encrypted message names no file the server can read.
function poster(name, count, { channelId = channel, scope = 'channel', encrypted = false } = {}) {
  const user = db.prepare("INSERT INTO users (username, password_hash) VALUES (?, ?)").run(name, bcrypt.hashSync('pw', 4)).lastInsertRowid;
  const files = [];
  for (let i = 0; i < count; i++) {
    const rel = `${name}-${i}.png`;
    fs.writeFileSync(path.join(UPLOADS_DIR, rel), 'x');
    db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, ?, 1, ?)').run(rel, user, scope);
    const content = encrypted ? JSON.stringify({ v: 1, ct: `ciphertext-${i}`, iv: 'x' }) : `/uploads/${rel}`;
    db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(channelId, user, content);
    files.push(rel);
  }
  return { user, files };
}
// The channel handlers on a socket of `user`, as the server registers them.
function channelHandlers(user) {
  const handlers = {};
  const socket = { user, on: (event, fn) => { handlers[event] = fn; }, emit() {} };
  const room = { emit() {}, to: () => room };
  registerChannels(socket, { db, io: { to: () => room }, state: {}, userHasPermission: () => false, broadcastChannelLists() {}, logAudit() {} });
  return handlers;
}
const stillServed = (files) => files.filter(rel => fs.existsSync(path.join(UPLOADS_DIR, rel)));
const held = (files) => files.filter(rel => fs.existsSync(path.join(DELETED_ATTACHMENTS_DIR, rel)));
// The timers auto-cleanup starts when registered, and those of src/auth.js,
// which it loads.
const timers = [];

test.after(() => {
  // The message handlers start these sweeps when first registered.
  clearInterval(global.__havenBurnSweep);
  clearInterval(global.__havenScheduleSweep);
  for (const timer of timers) clearInterval(timer);
  // Windows will not delete the folder while the database is open.
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('scrubbing a member who posted more than 200 files moves every one of them', async () => {
  const { user, files } = poster('spammer', 250);
  const r = await scrubUserMessages({ db, io: null }, user);
  assert.equal(r.deleted, 250);
  assert.deepEqual(stillServed(files), []);
  assert.equal(held(files).length, 250);
});

test('deleting all your own messages moves every file past the first 200', async () => {
  const { user, files } = poster('leaver', 250);
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('allow_self_purge', 'true')").run();
  const handlers = {};
  const socket = { user: { id: user, username: 'leaver', displayName: 'leaver' }, on: (event, fn) => { handlers[event] = fn; }, emit() {} };
  const io = { to: () => ({ emit() {} }) };
  registerMessages(socket, { db, io, state: {}, logAudit() {} });
  const reply = await new Promise(resolve => handlers['self-purge-messages']({ password: 'pw' }, resolve));
  assert.equal(reply.deleted, 250, JSON.stringify(reply));
  assert.deepEqual(stillServed(files), []);
  assert.equal(held(files).length, 250);
});

test('deleting a channel moves every file past the first 200', async () => {
  const doomed = db.prepare("INSERT INTO channels (name, code) VALUES ('doomed', 'cdef5678')").run().lastInsertRowid;
  const { files } = poster('poster', 250, { channelId: doomed });
  const handlers = channelHandlers({ id: 0, username: 'admin', isAdmin: true });
  await handlers['delete-channel']({ code: 'cdef5678' });
  assert.equal(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(doomed), undefined);
  assert.deepEqual(stillServed(files), []);
  assert.equal(held(files).length, 250);
});

test('deleting a DM moves every file past the first 200', async () => {
  const dm = db.prepare("INSERT INTO channels (name, code, is_dm) VALUES ('DM', 'dddd1234', 1)").run().lastInsertRowid;
  const { user, files } = poster('talker', 250, { channelId: dm, scope: 'dm' });
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(dm, user);
  const handlers = channelHandlers({ id: user, username: 'talker' });
  // The app sends every file it finds in the DM, the plaintext ones too.
  const attachments = files.map(rel => `/uploads/${rel}`);
  const reply = await new Promise(resolve => handlers['delete-dm']({ code: 'dddd1234', confirmed: true, attachments }, resolve));
  assert.deepEqual(reply, { success: true });
  assert.deepEqual(stillServed(files), []);
  assert.equal(held(files).length, 250);
});

test('deleting an encrypted DM moves every file the app names past the first 200', async () => {
  const dm = db.prepare("INSERT INTO channels (name, code, is_dm) VALUES ('DM', 'dddd5678', 1)").run().lastInsertRowid;
  const { user, files } = poster('whisperer', 250, { channelId: dm, scope: 'dm', encrypted: true });
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(dm, user);
  const handlers = channelHandlers({ id: user, username: 'whisperer' });
  // The server cannot read these messages, so only the app's list names their files.
  const attachments = files.map(rel => `/uploads/${rel}`);
  const reply = await new Promise(resolve => handlers['delete-dm']({ code: 'dddd5678', confirmed: true, attachments }, resolve));
  assert.deepEqual(reply, { success: true });
  assert.deepEqual(stillServed(files), []);
  assert.equal(held(files).length, 250);
});

test('auto-cleanup moves every file of the old messages it deletes', async (t) => {
  const old = db.prepare("INSERT INTO channels (name, code) VALUES ('old', 'eeee1234')").run().lastInsertRowid;
  const { files } = poster('ancient', 250, { channelId: old });
  db.prepare("UPDATE messages SET created_at = datetime('now', '-30 days') WHERE channel_id = ?").run(old);
  const setting = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  setting.run('cleanup_enabled', 'true');
  setting.run('cleanup_max_age_days', '7');
  // Registered as server.js does it, with the same upload path pattern.
  const native = { setInterval: global.setInterval, setTimeout: global.setTimeout };
  const mocks = Object.keys(native).map(name => t.mock.method(global, name, (...args) => {
    const timer = native[name](...args);
    timers.push(timer);
    return timer;
  }));
  try {
    require('../src/routes/maintenance')({
      app: { get() {}, post() {}, delete() {} }, db, late: {},
      UPLOAD_PATH_RE: /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g,
      isSafeUploadRelPath: storage.isSafeUploadRelPath, moveUploadToDeleted: storage.softDelete,
    });
  } finally { for (const m of mocks) m.mock.restore(); }
  await global.runAutoCleanup();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(old).n, 0);
  assert.deepEqual(stillServed(files), []);
  assert.equal(held(files).length, 250);
});
