'use strict';

// A restart in the middle of a backup used to leave its unfinished zip
// (auto-backups/.partial-*.zip) and its copy of the database (.backup-*.db)
// on disk for good. Both are now removed when the routes are set up, before
// any backup can start.
//
//   node --test test/backupLeftovers.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-backup-leftovers-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'backup-leftovers-test-secret';

const { initDatabase } = require('../src/database');

const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
});

test('files left by an interrupted backup are removed at startup', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const autoDir = path.join(DATA, 'auto-backups');
  fs.mkdirSync(autoDir, { recursive: true });
  const leftovers = [
    path.join(autoDir, '.partial-1765065600000-k3j2h1g9.zip'),
    path.join(DATA, '.backup-1765065600000-k3j2h1g9.db'),
    path.join(DATA, '.backup-1765065600000-k3j2h1g9.db-journal'),
  ];
  const finished = path.join(autoDir, 'haven-backup-full-2026-12-07T00-00-00.zip');
  for (const f of [...leftovers, finished]) fs.writeFileSync(f, 'x');

  // Loaded under the mocked timers, so their intervals do not keep the
  // test process running.
  const route = () => {};
  const app = { get: route, post: route, delete: route };
  const { buildBackupFile } = require('../src/routes/backup')({ app, verifyAdminFromDb: () => true, late: {} });
  require('../src/routes/maintenance')({
    app, UPLOAD_PATH_RE: /\/uploads\/([\w.-]+)/g, isSafeUploadRelPath: () => true,
    moveUploadToDeleted: async () => {}, verifyAdminFromDb: () => true, buildBackupFile, db, late: {},
  });

  for (const f of leftovers) assert.equal(fs.existsSync(f), false, `${path.basename(f)} was not removed`);
  assert.ok(fs.existsSync(finished), 'a finished backup was removed');
  assert.ok(fs.existsSync(path.join(DATA, 'haven.db')), 'the live database was removed');
});
