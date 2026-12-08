'use strict';

/**
 * A restore that fails part-way closes the backup zip and the staged
 * database. The restore route deletes both after a failure, and a file
 * that is still open keeps its disk space until Haven restarts.
 *
 *   node --test test/backupExtract.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');
const { extractFullBackup } = require('../src/backupExtract');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-backup-extract-'));
test.after(() => fs.rmSync(DIR, { recursive: true, force: true }));

// Large enough that the zip is still being read when the copy fails.
const DB = crypto.randomBytes(1024 * 1024);

function makeBackup(name, { corruptDb = false } = {}) {
  const zip = new AdmZip();
  zip.addFile('manifest.json', Buffer.from(JSON.stringify({ app: 'haven' })));
  zip.addFile('haven.db', DB);
  zip.addFile('uploads/a.txt', Buffer.from('hello'));
  const file = path.join(DIR, name);
  zip.writeZip(file);
  if (corruptDb) {
    // 0xff starts a deflate block of the reserved type, so inflating fails.
    const buf = fs.readFileSync(file);
    const at = buf.indexOf('haven.db'); // the entry's local header name
    buf[at + 'haven.db'.length + buf.readUInt16LE(at - 2)] = 0xff;
    fs.writeFileSync(file, buf);
  }
  return file;
}

// File descriptors of this process that still point at any of the files.
function openFds(files) {
  const ids = new Set(files.map((f) => { const st = fs.statSync(f); return `${st.dev}:${st.ino}`; }));
  return fs.readdirSync('/dev/fd').filter((fd) => {
    try { const st = fs.fstatSync(Number(fd)); return ids.has(`${st.dev}:${st.ino}`); } catch { return false; }
  });
}

async function fdsLeftOpen(files) {
  for (let i = 0; i < 50; i++) {
    if (!openFds(files).length) return [];
    await new Promise((r) => setTimeout(r, 20));
  }
  return openFds(files);
}

const noFdDir = process.platform === 'win32' && 'no /dev/fd on Windows';

test('a staged path that cannot be written closes the zip', { skip: noFdDir }, async () => {
  const zip = makeBackup('unwritable.zip');
  const stagedDb = path.join(DIR, 'missing', 'haven.db.restore');
  await assert.rejects(extractFullBackup(zip, stagedDb, path.join(DIR, 'unwritable-uploads')), { code: 'ENOENT' });
  assert.deepStrictEqual(await fdsLeftOpen([zip]), []);
});

test('a corrupt database entry closes the zip and the staged database', { skip: noFdDir }, async () => {
  const zip = makeBackup('corrupt.zip', { corruptDb: true });
  const stagedDb = path.join(DIR, 'corrupt.db.restore');
  await assert.rejects(extractFullBackup(zip, stagedDb, path.join(DIR, 'corrupt-uploads')), { message: /invalid block type/ });
  assert.deepStrictEqual(await fdsLeftOpen([zip, stagedDb]), []);
});

test('a good backup is staged in full and nothing stays open', { skip: noFdDir }, async () => {
  const zip = makeBackup('good.zip');
  const stagedDb = path.join(DIR, 'good.db.restore');
  const stagedUploads = path.join(DIR, 'good-uploads');
  const manifest = await extractFullBackup(zip, stagedDb, stagedUploads);
  assert.strictEqual(manifest.app, 'haven');
  assert.ok(fs.readFileSync(stagedDb).equals(DB));
  assert.strictEqual(fs.readFileSync(path.join(stagedUploads, 'a.txt'), 'utf8'), 'hello');
  assert.deepStrictEqual(await fdsLeftOpen([zip, stagedDb]), []);
});
