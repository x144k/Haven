'use strict';

// Update Now makes a backup first, as a rollback point. The backup is written
// after the request returns, so the updater (and Haven's exit after it) waits
// until it is done.
//
//   node --test test/updateBackup.test.js

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-update-backup-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'j'.repeat(64);
// Supervised, Haven waits for the updater to exit before it exits itself,
// so the fake updater below never ends this process.
process.env.HAVEN_SUPERVISED = 'true';

const { initDatabase } = require('../src/database');

const db = initDatabase();
db.prepare("INSERT INTO server_settings (key, value) VALUES ('auto_backup_enabled', 'true')").run();
const adminId = db.prepare("INSERT INTO users (username, password_hash, is_admin) VALUES ('admin', 'x', 1)").run().lastInsertRowid;

// The backup stands in for buildBackupFile and is written when the test says.
let writeBackup = null;
function buildBackupFile(include, outPath) {
  return new Promise((resolve) => {
    writeBackup = () => {
      fs.writeFileSync(outPath, 'zip');
      resolve({ filePath: outPath, filename: 'haven-backup-test.zip' });
    };
  });
}

const routes = {};
const app = {
  get() {},
  delete() {},
  post: (route, ...handlers) => { routes[route] = handlers[handlers.length - 1]; },
};

// src/auth and the maintenance jobs start timers that would keep this process
// alive; they are cleared after the tests.
const timers = [];
const nativeSetInterval = global.setInterval;
const nativeSetTimeout = global.setTimeout;
const intervalMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  timers.push(timer);
  return timer;
});
const timeoutMock = test.mock.method(global, 'setTimeout', (...args) => {
  const timer = nativeSetTimeout(...args);
  timers.push(timer);
  return timer;
});
let generateToken;
try {
  ({ generateToken } = require('../src/auth'));
  require('../src/routes/maintenance')({ app, verifyAdminFromDb: () => true, buildBackupFile, db, late: {} });
} finally {
  intervalMock.mock.restore();
  timeoutMock.mock.restore();
}

const settle = () => new Promise((r) => setImmediate(r));

test.after(() => {
  for (const timer of timers) clearTimeout(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('Update Now starts the updater only once its backup is written', {
  skip: (fs.existsSync('/.dockerenv') || process.env.HAVEN_IN_DOCKER === 'true') && 'Docker installs are not updated from inside',
}, async (t) => {
  let spawned = 0;
  t.mock.method(childProcess, 'spawn', () => {
    spawned++;
    return { on() {}, unref() {} };
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const res = { status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
  routes['/api/admin/update/run']({ headers: { authorization: `Bearer ${generateToken({ id: adminId, username: 'admin', isAdmin: true })}` } }, res);
  assert.equal(res.body?.ok, true, JSON.stringify(res.body));

  t.mock.timers.tick(60 * 1000);
  await settle();
  assert.equal(spawned, 0, 'the updater waits for the backup');

  writeBackup();
  await settle();
  t.mock.timers.tick(1500);
  assert.equal(spawned, 1, 'the updater starts once the backup is written');
  assert.ok(fs.existsSync(path.join(DATA, 'auto-backups', 'haven-backup-test.zip')), 'the backup is in place');
});
