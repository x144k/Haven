'use strict';

// Only one auto-backup runs at a time. The last-run time is written when the
// zip is done, so an hourly check or a second Run now press during a long
// backup used to start another full backup alongside it.
//
//   node --test test/autoBackupOnce.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-auto-backup-once-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'auto-backup-once-test-secret';

const { initDatabase } = require('../src/database');

const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
});

test('a Run now or hourly check during a backup does not start another', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  // Loaded under the mocked timers, so its cleanup intervals do not keep
  // the test process running.
  const { generateToken } = require('../src/auth');
  const admin = db.prepare("INSERT INTO users (username, password_hash) VALUES ('ab-admin', 'x')").run().lastInsertRowid;
  const token = generateToken({ id: admin, username: 'ab-admin' });
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('auto_backup_enabled', 'true')").run();

  // A backup that runs until the test lets it finish.
  const builds = [];
  const buildBackupFile = (include, outPath) => new Promise((resolve) => {
    builds.push(() => {
      fs.writeFileSync(outPath, 'zip');
      resolve({ filePath: outPath, filename: `haven-backup-${builds.length}.zip` });
    });
  });
  const posts = {};
  const route = () => {};
  require('../src/routes/maintenance')({
    app: { get: route, post: (p, fn) => { posts[p] = fn; }, delete: route }, UPLOAD_PATH_RE: /\/uploads\/([\w.-]+)/g,
    isSafeUploadRelPath: () => true, moveUploadToDeleted: async () => {}, verifyAdminFromDb: () => true,
    buildBackupFile, db, late: {},
  });
  const runNow = () => {
    let body;
    const res = { status: () => res, json: (b) => { body = b; } };
    posts['/api/admin/auto-backups/run-now']({ headers: { authorization: `Bearer ${token}` } }, res);
    assert.deepEqual(body, { ok: true });
  };
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

  runNow();
  await settle();
  assert.equal(builds.length, 1);

  t.mock.timers.tick(60 * 60 * 1000);
  runNow();
  await settle();
  assert.equal(builds.length, 1);

  // Once it is done, the next Run now starts a new one.
  builds[0]();
  await settle();
  assert.ok(fs.existsSync(path.join(DATA, 'auto-backups', 'haven-backup-1.zip')));
  runNow();
  await settle();
  assert.equal(builds.length, 2);
});
