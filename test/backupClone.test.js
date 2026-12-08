'use strict';

// A backup with messages copies and scrubs the database in a worker thread,
// so the server keeps answering while it does. The copy in the zip still has
// no two-factor secrets, and no DMs unless they were asked for.
//
//   node --test test/backupClone.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { once } = require('node:events');
const { Writable } = require('node:stream');
const workerThreads = require('node:worker_threads');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-backup-clone-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'j'.repeat(64);

const AdmZip = require('adm-zip');
const Database = require('better-sqlite3');
const { initDatabase } = require('../src/database');

const db = initDatabase();
const app = { get: () => {}, post: () => {} };

// The backup routes load src/auth, whose cleanup timers would keep this
// process alive; they are cleared after the tests.
const importIntervals = [];
const nativeSetInterval = global.setInterval;
const importTimerMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  importIntervals.push(timer);
  return timer;
});
let buildBackupFile;
try {
  ({ buildBackupFile } = require('../src/routes/backup')({ app, verifyAdminFromDb: () => true, late: {} }));
} finally { importTimerMock.mock.restore(); }

const alice = db.prepare("INSERT INTO users (username, password_hash, totp_secret, totp_enabled) VALUES ('alice', 'x', 'ALICESECRET', 1)").run().lastInsertRowid;
db.prepare("INSERT INTO totp_backup_codes (user_id, code_hash) VALUES (?, 'h')").run(alice);
const room = db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('room', 'aa11aa11', ?)").run(alice).lastInsertRowid;
const dm = db.prepare("INSERT INTO channels (name, code, created_by, is_dm) VALUES ('dm', 'dd11dd11', ?, 1)").run(alice).lastInsertRowid;
db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'in the room')").run(room, alice);
db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'in the dm')").run(dm, alice);

const tempCopies = () => fs.readdirSync(DATA).filter((f) => f.startsWith('.backup-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function eventually(check) {
  for (let t = 0; t < 3000 && !check(); t += 50) await wait(50);
  return check();
}

// Opens the database copy inside a backup zip.
function backupDatabase(zipPath) {
  const file = path.join(DATA, `copy-${path.basename(zipPath)}.db`);
  fs.writeFileSync(file, new AdmZip(zipPath).getEntry('haven.db').getData());
  return new Database(file, { readonly: true });
}

test.after(() => {
  for (const timer of importIntervals) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a backup lets the server answer while it copies the database', async (t) => {
  const order = [];
  // The copy is put in the zip with archive.file once it is made.
  const createWriteStream = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', function (...args) {
    const output = createWriteStream.apply(this, args);
    output.on('pipe', (archive) => {
      const file = archive.file;
      archive.file = function (filepath, data) {
        if (data.name === 'haven.db') order.push('copy in the zip');
        return file.apply(this, arguments);
      };
    });
    return output;
  });
  setImmediate(() => order.push('server answered'));
  const out = path.join(DATA, 'answer.zip');
  await buildBackupFile(['messages'], out);
  assert.deepEqual(order, ['server answered', 'copy in the zip']);
  assert.ok(new AdmZip(out).getEntry('haven.db'), 'the backup has the database');
  assert.deepEqual(tempCopies(), []);
});

test('the database in a backup has no two-factor secrets and no DMs', async () => {
  const out = path.join(DATA, 'no-dms.zip');
  await buildBackupFile(['messages'], out);
  const copy = backupDatabase(out);
  try {
    assert.deepEqual({ ...copy.prepare('SELECT totp_secret, totp_enabled FROM users WHERE id = ?').get(alice) },
      { totp_secret: null, totp_enabled: 0 });
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM totp_backup_codes').get().n, 0);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 1').get().n, 0);
    assert.deepEqual(copy.prepare('SELECT content FROM messages').all().map((m) => m.content), ['in the room']);
  } finally {
    copy.close();
  }
  // Only the copy is scrubbed.
  assert.equal(db.prepare('SELECT totp_secret FROM users WHERE id = ?').get(alice).totp_secret, 'ALICESECRET');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(dm).n, 1);
});

test('a backup that asks for DMs keeps them, still without two-factor secrets', async () => {
  const out = path.join(DATA, 'dms.zip');
  await buildBackupFile(['messages', 'dms'], out);
  const copy = backupDatabase(out);
  try {
    assert.equal(copy.prepare('SELECT totp_secret FROM users WHERE id = ?').get(alice).totp_secret, null);
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 1').get().n, 1);
    assert.deepEqual(copy.prepare('SELECT content FROM messages ORDER BY id').all().map((m) => m.content), ['in the room', 'in the dm']);
  } finally {
    copy.close();
  }
});

test('a backup that fails while the database is copied removes the copy once it is made', async (t) => {
  const exits = [];
  const RealWorker = workerThreads.Worker;
  workerThreads.Worker = class extends RealWorker {
    constructor(...args) {
      super(...args);
      exits.push(once(this, 'exit'));
    }
  };
  t.after(() => { workerThreads.Worker = RealWorker; });
  // The backup file refuses its first write, before the copy is made.
  t.mock.method(fs, 'createWriteStream', () => new Writable({
    write(chunk, enc, cb) { cb(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })); },
  }));
  await assert.rejects(buildBackupFile(['messages'], path.join(DATA, 'full.zip')), { code: 'ENOSPC' });
  assert.equal(exits.length, 1, 'the copy was made in a worker');
  await Promise.all(exits);
  assert.ok(await eventually(() => tempCopies().length === 0), 'the copy is removed');
});
