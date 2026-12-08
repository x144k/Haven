'use strict';

// A backup download closed part-way, or an auto-backup whose disk fills
// part-way, stops the zip archive: it ends, closes the file it was reading,
// and closes the bucket downloads it had not finished reading. An archive
// error stops the archive and the bucket copy the same way.
//
//   node --test test/backupAbort.test.js

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Readable, Writable } = require('node:stream');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-backup-abort-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'j'.repeat(64);

const { initDatabase } = require('../src/database');
const { UPLOADS_DIR } = require('../src/paths');
const storage = require('../src/storage');

const db = initDatabase();
const routes = {};
const app = { get: (p, ...h) => { routes[p] = h.at(-1); }, post: () => {} };

// The backup routes load src/auth, whose cleanup timers would keep this
// process alive; they are cleared after the tests.
const importIntervals = [];
const nativeSetInterval = global.setInterval;
const importTimerMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  importIntervals.push(timer);
  return timer;
});
let issueTicket, buildBackupFile;
try {
  ({ issueTicket } = require('../src/adminReauth'));
  ({ buildBackupFile } = require('../src/routes/backup')({ app, verifyAdminFromDb: () => true, late: {} }));
} finally { importTimerMock.mock.restore(); }

// Random bytes do not compress, so each file is bigger than the archive's buffers.
for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(UPLOADS_DIR, `big${i}.bin`), crypto.randomBytes(4 << 20));

const openFds = () => fs.readdirSync('/dev/fd').length;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function eventually(check) {
  for (let t = 0; t < 3000 && !check(); t += 50) await wait(50);
  return check();
}

// A backup download, which the browser closes after `closeAfter` bytes, at
// the first bytes after the archive has added `closeAfterEntries` entries, or
// just as it adds entry number `closeAtEntry`, before archiver starts the next.
// Returns the archive the backup piped into it; `onClose` runs as it closes.
async function download(include, { closeAfter = Infinity, closeAfterEntries = Infinity, closeAtEntry = Infinity, onClose = () => {} } = {}) {
  let got = 0;
  let entries = 0;
  const res = new Writable({
    write(chunk, enc, cb) {
      got += chunk.length;
      if (got > closeAfter || entries >= closeAfterEntries) { onClose(); this.destroy(); } else cb();
    },
  });
  res.on('pipe', (src) => {
    res.archive = src;
    src.on('entry', () => { if (++entries === closeAtEntry) { onClose(); res.destroy(); } });
  });
  Object.assign(res, { setTimeout() {}, setHeader() {}, headersSent: true });
  await routes['/api/admin/backup']({ query: { ticket: issueTicket(1, 'backup', { include }) }, setTimeout() {} }, res);
  return res.archive;
}

// A bucket of five files. Like a bucket response, each body hands out its
// bytes only as they are read. A fetch waits for `fetching(rel)`, if that
// returns a promise. Returns the bodies fetched so far.
function fakeBucket(fetching = () => {}) {
  for (const rel of ['a.bin', 'b.bin', 'c.bin', 'd.bin', 'e.bin']) {
    db.prepare("INSERT OR IGNORE INTO media_objects (rel_path, bytes, state) VALUES (?, 1, 'live')").run(rel);
  }
  const bodies = [];
  storage.setStorage({
    kind: 's3',
    async getStream(rel) {
      await fetching(rel);
      const stream = Readable.from((function* () { for (let i = 0; i < 16; i++) yield crypto.randomBytes(64 << 10); })());
      bodies.push(stream);
      return { stream };
    },
  });
  return bodies;
}

test.after(() => {
  for (const timer of importIntervals) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const fdsReadable = { skip: !fs.existsSync('/dev/fd') && 'needs /dev/fd' };

// The database copy is read through a second connection to haven.db. While
// the server's own connection holds locks on the file, SQLite keeps that
// connection's file open after it closes (closing it would drop the locks)
// and reuses it for the next copy. So one backup runs before files are counted.
test.before(() => buildBackupFile(['messages'], path.join(DATA, 'first.zip')));

test('a download closed part-way ends the archive and closes its files', fdsReadable, async () => {
  const before = openFds();
  const archive = await download('messages,files', { closeAfter: 1 << 20 });
  assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
  assert.ok(await eventually(() => openFds() <= before), 'no file is left open');
  assert.deepEqual(fs.readdirSync(DATA).filter((f) => f.startsWith('.backup-')), []);
});

test('an auto-backup whose disk fills part-way ends the archive and closes its files', fdsReadable, async (t) => {
  // The backup file refuses everything after its first megabyte.
  let archive = null;
  t.mock.method(fs, 'createWriteStream', () => {
    let got = 0;
    const output = new Writable({
      write(chunk, enc, cb) {
        got += chunk.length;
        if (got > 1 << 20) cb(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
        else cb();
      },
    });
    output.on('pipe', (src) => { archive = src; });
    return output;
  });
  const before = openFds();
  await assert.rejects(buildBackupFile(['messages', 'files'], path.join(DATA, 'auto.zip')), { code: 'ENOSPC' });
  assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
  assert.ok(await eventually(() => openFds() <= before), 'no file is left open');
});

const unreadableFiles = { skip: fdsReadable.skip || (process.getuid?.() === 0 && 'root can read any file') };

test('an auto-backup that cannot read an upload closes and removes its file', unreadableFiles, async () => {
  const unreadable = path.join(UPLOADS_DIR, 'zz-unreadable.bin');
  fs.writeFileSync(unreadable, 'x');
  fs.chmodSync(unreadable, 0);
  try {
    const before = openFds();
    const out = path.join(DATA, 'auto.zip');
    await assert.rejects(buildBackupFile(['messages', 'files'], out), { code: 'EACCES' });
    assert.ok(await eventually(() => openFds() <= before), 'no file is left open');
    assert.equal(fs.existsSync(out), false);
  } finally {
    fs.rmSync(unreadable, { force: true });
  }
});

test('a download closed part-way stops the bucket copy and closes its unread downloads', async () => {
  // Each entry queued ahead of the first bucket file (manifest, structure)
  // lets one more bucket file be appended, so several are queued when the
  // download closes during the first. Messages are left out: the bucket copy
  // would wait for the database copy, and both entries are in by then.
  const bodies = fakeBucket();
  try {
    let fetchedAtClose = -1;
    const archive = await download('channels,users,settings,files',
      { closeAfter: 1 << 20, onClose: () => { fetchedAtClose = bodies.length; } });
    assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
    await wait(100);
    assert.ok(fetchedAtClose > 0 && bodies.length === fetchedAtClose, 'no bucket file was fetched after the close');
    assert.ok(bodies.filter((b) => !b.readableEnded).length >= 2, 'several bucket downloads were left unread');
    assert.ok(bodies.every((b) => b.destroyed), 'every bucket download is closed');
  } finally {
    storage.setStorage(null);
  }
});

test('a download closed after the bucket copy has appended every file closes the downloads still queued', async () => {
  // The bucket copy waits for one 'entry' per file, and any entry ends a
  // wait, so the fifth entry ends its last wait: it has appended all five
  // files and returned while the archive, which also holds the manifest and
  // structure, still has three entries to go. Messages are left out, as in
  // the test above.
  const bodies = fakeBucket();
  try {
    let fetchedAtClose = -1;
    const archive = await download('channels,users,settings,files',
      { closeAfterEntries: 5, onClose: () => { fetchedAtClose = bodies.length; } });
    assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
    assert.equal(fetchedAtClose, 5, 'every bucket file was fetched before the close');
    assert.ok(bodies.some((b) => !b.readableEnded), 'a bucket download was left unread');
    assert.ok(await eventually(() => bodies.every((b) => b.destroyed)), 'every bucket download is closed');
  } finally {
    storage.setStorage(null);
  }
});

test('a download closed just as the archive adds an entry ends the archive and closes the downloads still queued', async () => {
  // archiver starts its next entry one setImmediate after it adds one, so
  // this download closes while its queue is busy with no entry being read.
  // The bucket copy has returned at the fifth entry (see above), so at the
  // sixth the last bucket file is still queued. Messages are left out, as in
  // the tests above.
  const bodies = fakeBucket();
  try {
    const archive = await download('channels,users,settings,files', { closeAtEntry: 6 });
    assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
    assert.equal(bodies.length, 5, 'every bucket file was fetched');
    assert.ok(bodies.some((b) => !b.readableEnded), 'a bucket download was left unread');
    assert.ok(await eventually(() => bodies.every((b) => b.destroyed)), 'every bucket download is closed');
  } finally {
    storage.setStorage(null);
  }
});

test('a download closed while the bucket copy fetches its next file ends the archive', async () => {
  // The third fetch, which starts once the manifest and structure are in,
  // comes back only after the download has closed during the first bucket
  // file, so the copy stops while the archive is still reading that file.
  // Messages are left out, as in the tests above.
  let closed;
  const close = new Promise((resolve) => { closed = resolve; });
  let firstReadAtStop = null;
  const bodies = fakeBucket((rel) => rel === 'c.bin' && close
    .then(() => new Promise((resolve) => setImmediate(resolve)))
    .then(() => { firstReadAtStop = bodies[0].readableEnded; }));
  try {
    const archive = await download('channels,users,settings,files', { closeAfter: 1 << 18, onClose: () => closed() });
    assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
    assert.equal(firstReadAtStop, false, 'the archive was still reading the first bucket file');
    assert.ok(await eventually(() => bodies.every((b) => b.destroyed)), 'every bucket download is closed');
  } finally {
    storage.setStorage(null);
  }
});

test('an archive error ends the archive, stops the bucket copy and closes its unread downloads', async (t) => {
  // Reading the temporary database copy fails, as on a disk error. archiver
  // opens files with archiver-utils, which uses graceful-fs.
  const gracefulFs = require(require.resolve('graceful-fs', { paths: [path.dirname(require.resolve('archiver-utils'))] }));
  const createReadStream = gracefulFs.createReadStream;
  t.mock.method(gracefulFs, 'createReadStream', function (file, ...rest) {
    if (!String(file).includes('.backup-')) return createReadStream.call(this, file, ...rest);
    const stream = new Readable({ read() {} });
    setImmediate(() => stream.destroy(Object.assign(new Error('i/o error'), { code: 'EIO' })));
    return stream;
  });
  t.mock.method(console, 'error', () => {});
  const bodies = fakeBucket();
  try {
    const archive = await download('channels,users,settings,messages,files');
    const fetchedAtError = bodies.length;
    await wait(100);
    assert.equal(console.error.mock.calls[0]?.arguments[1]?.code, 'EIO');
    assert.ok(await eventually(() => archive.readableEnded), 'the archive ended');
    assert.equal(bodies.length, fetchedAtError, 'no bucket file was fetched after the error');
    assert.ok(bodies.some((b) => !b.readableEnded), 'a bucket download was left unread');
    assert.ok(await eventually(() => bodies.every((b) => b.destroyed)), 'every bucket download is closed');
  } finally {
    storage.setStorage(null);
  }
});
