'use strict';

// Files of deleted encrypted DM messages are moved by a sweep that runs every
// five minutes (src/routes/maintenance.js), up to 500 at a time. Each file is
// looked for in the messages table twice before it goes. A file that is
// already gone was still looked for, and nothing else on the server ran
// until the whole batch was done.
//
//   node --test test/e2eFileRelease.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-e2e-release-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'e2e-release-test-secret';

const { initDatabase } = require('../src/database');
const { UPLOADS_DIR, DELETED_ATTACHMENTS_DIR } = require('../src/paths');
const storage = require('../src/storage');

const db = initDatabase();
const queue = (files) => { for (const rel of files) db.prepare('INSERT INTO released_uploads (rel_path) VALUES (?)').run(rel); };
const queued = () => db.prepare('SELECT COUNT(*) AS n FROM released_uploads').get().n;
// The timers auto-cleanup starts when registered, and those of src/auth.js,
// which it loads. The five-minute one is the sweep.
const timers = [];
let release;

test.before(async () => {
  const native = { setInterval: global.setInterval, setTimeout: global.setTimeout };
  for (const name of Object.keys(native)) {
    global[name] = (fn, ms, ...args) => {
      const timer = native[name](fn, ms, ...args);
      timers.push(timer);
      if (name === 'setInterval' && ms === 5 * 60 * 1000) release = fn;
      return timer;
    };
  }
  try {
    const registerMaintenance = require('../src/routes/maintenance');
    release = null;   // only a timer of the registration itself
    registerMaintenance({
      app: { get() {}, post() {}, delete() {} }, db, late: {},
      UPLOAD_PATH_RE: /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g,
      isSafeUploadRelPath: storage.isSafeUploadRelPath, moveUploadToDeleted: storage.softDelete,
    });
  } finally { Object.assign(global, native); }
  assert.equal(typeof release, 'function', 'the sweep is on its five-minute timer');
  await release();   // the run at registration, with nothing queued
});

test.after(() => {
  for (const timer of timers) clearInterval(timer);
  // Windows will not delete the folder while the database is open.
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a file that is already gone is not looked for in the messages', async (t) => {
  const prepare = db.prepare;
  let scans = 0;
  t.mock.method(db, 'prepare', function (sql) {
    const stmt = prepare.call(this, sql);
    if (/FROM messages\b/.test(sql)) {
      const get = stmt.get;
      stmt.get = function (...args) { scans++; return get.apply(this, args); };
    }
    return stmt;
  });
  queue(['moved-earlier.png']);
  await release();
  assert.equal(scans, 0);
  assert.equal(queued(), 0, 'its name leaves the queue');
});

test('the server gets a turn between files, and every file still moves', async () => {
  const files = ['first.png', 'second.png', 'third.png'];
  for (const rel of files) fs.writeFileSync(path.join(UPLOADS_DIR, rel), 'x');
  queue(files);
  let left = null;
  setImmediate(() => { left = queued(); });
  await release();
  assert.ok(left > 0, `other work waited until the sweep had finished (files left when it ran: ${left})`);
  assert.equal(queued(), 0);
  assert.deepEqual(files.filter(rel => fs.existsSync(path.join(UPLOADS_DIR, rel))), []);
  assert.equal(files.filter(rel => fs.existsSync(path.join(DELETED_ATTACHMENTS_DIR, rel))).length, 3);
});
