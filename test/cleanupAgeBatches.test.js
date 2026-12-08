'use strict';

// Auto-cleanup's age limit removes expired messages a batch at a time and
// lets other work run in between. Turning it on over a long history used to
// delete every old message in one statement, and nothing else ran until the
// whole lot was gone.
//
//   node --test test/cleanupAgeBatches.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-cleanup-age-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'cleanup-age-test-secret';

const { initDatabase } = require('../src/database');

const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
});

test('expired messages go in batches, with other work let in between', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const user = db.prepare("INSERT INTO users (username, password_hash) VALUES ('ca-alice', 'x')").run().lastInsertRowid;
  const channel = db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('old', 'ca000001', ?)").run(user).lastInsertRowid;
  const add = db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)');
  // An old thread whose reply comes more than a batch after its head: the
  // reply goes with the head, and its file must still be moved.
  const head = add.run(channel, user, 'old thread /uploads/head.png', '2020-01-01 00:00:00').lastInsertRowid;
  const ids = db.transaction(() => {
    const out = [];
    for (let i = 0; i < 3000; i++) out.push(add.run(channel, user, 'old', '2020-01-01 00:00:00').lastInsertRowid);
    return out;
  })();
  db.prepare("INSERT INTO messages (channel_id, user_id, content, created_at, thread_id) VALUES (?, ?, 'old reply /uploads/reply.png', '2020-01-01 00:00:00', ?)").run(channel, user, head);
  const pinned = add.run(channel, user, 'old and pinned', '2020-01-01 00:00:00').lastInsertRowid;
  db.prepare('INSERT INTO pinned_messages (message_id, channel_id, pinned_by) VALUES (?, ?, ?)').run(pinned, channel, user);
  const recent = db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'new')").run(channel, user).lastInsertRowid;
  db.prepare("INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, '👍')").run(ids[2500], user);
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('cleanup_enabled', 'true')").run();
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('cleanup_max_age_days', '365')").run();
  const left = () => db.prepare("SELECT COUNT(*) AS n FROM messages WHERE content = 'old'").get().n;

  // The files are checked once, after the last batch, so none moves while
  // old messages are still left.
  const moved = [];
  const leftWhenMoved = [];
  const route = () => {};
  require('../src/routes/maintenance')({
    app: { get: route, post: route, delete: route }, UPLOAD_PATH_RE: /\/uploads\/([\w.-]+)/g,
    isSafeUploadRelPath: () => true, verifyAdminFromDb: () => false,
    moveUploadToDeleted: async (rel) => { moved.push(rel); leftWhenMoved.push(left()); },
    buildBackupFile: async () => {}, db, late: {},
  });

  // Something else waiting on the event loop gets a turn while the old
  // messages are still going.
  const seen = [];
  let done = false;
  const look = () => { if (done) return; seen.push(left()); setImmediate(look); };
  setImmediate(look);
  await global.runAutoCleanup();
  done = true;
  await new Promise((r) => setImmediate(r));

  assert.equal(left(), 0);
  assert.ok(seen.some((n) => n > 0 && n < 3000), `counts seen while it ran: ${[...new Set(seen)].join(', ')}`);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(pinned));
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(recent));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reactions WHERE message_id = ?').get(ids[2500]).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id = ? OR thread_id = ?').get(head, head).n, 0);
  assert.deepEqual(moved.sort(), ['head.png', 'reply.png']);
  assert.deepEqual(leftWhenMoved, [0, 0]);
});
