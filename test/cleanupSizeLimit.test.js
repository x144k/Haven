'use strict';

// Auto-Cleanup's Max DB Size trims the oldest messages once the database
// holds more than the limit. SQLite keeps the pages a delete frees inside the
// file for reuse, so the file never shrinks; reading its size made every run
// delete another tenth of the messages, every 15 minutes, for good.
//
//   node --test test/cleanupSizeLimit.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-cleanup-size-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'j'.repeat(64);

const { initDatabase } = require('../src/database');
const { DB_PATH } = require('../src/paths');

const db = initDatabase();
const noop = () => {};
require('../src/routes/maintenance')({
  app: { get: noop, post: noop, delete: noop }, UPLOAD_PATH_RE: /\/uploads\/(\S+)/g,
  isSafeUploadRelPath: () => true, moveUploadToDeleted: async () => {}, db, late: {},
});
const count = () => db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;

// maintenance.js loads src/auth.js and starts its jobs on timers, so end the
// process once done.
test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
  setImmediate(() => process.exit(0));
});

test('the size trim stops once the messages left fit under the limit', async () => {
  const user = db.prepare("INSERT INTO users (username, password_hash) VALUES ('size-trim', 'x')").run().lastInsertRowid;
  const channel = db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('general', 'sizetrim', ?)").run(user).lastInsertRowid;
  const insert = db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)');
  db.transaction(() => { for (let i = 0; i < 6000; i++) insert.run(channel, user, 'x'.repeat(4000)); })();
  db.pragma('wal_checkpoint(TRUNCATE)');
  // A limit 1-2 MB under the file. A tenth of these messages takes up more
  // than 2 MB, so one trim brings what is left under it.
  const limitMb = Math.floor(fs.statSync(DB_PATH).size / (1024 * 1024)) - 1;
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('cleanup_enabled', 'true'), ('cleanup_max_size_mb', ?)").run(String(limitMb));

  await global.runAutoCleanup();
  assert.equal(count(), 5400);
  await global.runAutoCleanup();
  assert.equal(count(), 5400);
});
