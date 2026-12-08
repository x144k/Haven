'use strict';

// Auto-Cleanup's uploads limit: the oldest messages with files go until the
// uploads are back under the limit, and nothing else is touched. Sizes come
// from the media index (media_objects), as src/storage keeps it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { uploadsSizeBytes, trimUploadsToLimit } = require('../src/uploadsTrim');

const KB = 1024;
const RE = /\/uploads\/([A-Za-z0-9_.-]+)/g;
const extractPaths = (content) => {
  const out = [];
  if (typeof content !== 'string') return out;
  RE.lastIndex = 0;
  let m;
  while ((m = RE.exec(content)) !== null) out.push(m[1]);
  return out;
};

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-uploads-trim-'));
  const moved = [];
  const file = (name, kb) => {
    fs.writeFileSync(path.join(root, name), Buffer.alloc(kb * KB));
    db.prepare("INSERT INTO media_objects (rel_path, bytes, state) VALUES (?, ?, 'live')").run(name, kb * KB);
  };
  const move = (rel) => {
    const dst = path.join(root, 'deleted-attachments', rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(path.join(root, rel), dst);
    db.prepare("UPDATE media_objects SET state = 'deleted' WHERE rel_path = ?").run(rel);
    moved.push(rel);
  };
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE media_objects (rel_path TEXT PRIMARY KEY, bytes INTEGER NOT NULL, content_type TEXT,
      state TEXT NOT NULL DEFAULT 'live', created_at DATETIME, deleted_at DATETIME);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, cleanup_exempt INTEGER DEFAULT 0);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, content TEXT, e2e_files TEXT,
      is_archived INTEGER DEFAULT 0, thread_id INTEGER, created_at TEXT, poll_data TEXT);
    CREATE TABLE pinned_messages (message_id INTEGER);
    CREATE TABLE reactions (message_id INTEGER, emoji TEXT);
    CREATE TABLE upload_ownership (rel_path TEXT PRIMARY KEY, user_id INTEGER, bytes INTEGER DEFAULT 0, scope TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, avatar TEXT, border TEXT, banner TEXT);
    CREATE TABLE user_personas (avatar TEXT);
    CREATE TABLE webhooks (avatar_url TEXT);
    CREATE TABLE roles (icon TEXT);
    CREATE TABLE server_settings (key TEXT, value TEXT);
    CREATE TABLE custom_sounds (filename TEXT);
    CREATE TABLE custom_emojis (filename TEXT);
    CREATE TABLE stickers (filename TEXT);
    CREATE TABLE scheduled_messages (content TEXT);
    INSERT INTO channels (id, cleanup_exempt) VALUES (1, 0), (2, 1);
  `);
  let n = 0;
  const msg = (content, opts = {}) => {
    n++;
    const at = `2026-01-${String(n).padStart(2, '0')} 12:00:00`;
    return db.prepare('INSERT INTO messages (channel_id, content, e2e_files, is_archived, created_at, poll_data) VALUES (?, ?, ?, ?, ?, ?)')
      .run(opts.channel || 1, content, opts.e2e || null, opts.archived ? 1 : 0, at, opts.poll || null).lastInsertRowid;
  };
  const ids = () => db.prepare('SELECT id FROM messages ORDER BY id').all().map(r => r.id);
  return { root, db, file, msg, move, moved, ids };
}

test('the size leaves out deleted-attachments and adds the local bot audio folder', async () => {
  const t = setup();
  t.file('a.png', 10);
  t.file('old.png', 50);
  t.move('old.png');
  assert.equal(await uploadsSizeBytes(t.db), 10 * KB);
  const botAudio = path.join(t.root, 'bot-audio');
  fs.mkdirSync(botAudio);
  fs.writeFileSync(path.join(botAudio, 'clip.mp3'), Buffer.alloc(3 * KB));
  assert.equal(await uploadsSizeBytes(t.db, [botAudio]), 13 * KB);
});

test('the oldest messages with files go, just enough to get under the limit', async () => {
  const t = setup();
  t.file('avatar.png', 30);           // no message points at it
  for (const f of ['one', 'two', 'three', 'four']) t.file(`${f}.png`, 20);
  const text = t.msg('just text, no file');
  const one = t.msg('/uploads/one.png');
  const two = t.msg('look /uploads/two.png');
  const three = t.msg('/uploads/three.png');
  const four = t.msg('/uploads/four.png');
  t.db.prepare('INSERT INTO reactions (message_id, emoji) VALUES (?, ?)').run(one, 'x');

  // 110 KB in the folder, limit 75: two 20 KB files have to go.
  const r = await trimUploadsToLimit({ db: t.db, maxBytes: 75 * KB, extractPaths: extractPaths, move: t.move });
  assert.equal(r.deleted, 2);
  assert.deepEqual(t.ids(), [text, three, four]);
  assert.deepEqual(t.moved.sort(), ['one.png', 'two.png']);
  assert.ok(fs.existsSync(path.join(t.root, 'avatar.png')), 'files no message points at stay');
  assert.equal(t.db.prepare('SELECT COUNT(*) c FROM reactions').get().c, 0);
  assert.ok(await uploadsSizeBytes(t.db) <= 75 * KB);
  void two;
});

test('pinned, archived and exempt messages stay, and so do messages whose files are gone', async () => {
  const t = setup();
  for (const f of ['p', 'a', 'e', 'x']) t.file(`${f}.png`, 20);
  const pinned = t.msg('/uploads/p.png');
  t.db.prepare('INSERT INTO pinned_messages (message_id) VALUES (?)').run(pinned);
  const archived = t.msg('/uploads/a.png', { archived: true });
  const exempt = t.msg('/uploads/e.png', { channel: 2 });
  const missing = t.msg('/uploads/nothere.png');
  const plain = t.msg('/uploads/x.png');

  const r = await trimUploadsToLimit({ db: t.db, maxBytes: 10 * KB, extractPaths, move: t.move });
  assert.equal(r.deleted, 1);
  assert.deepEqual(t.ids(), [pinned, archived, exempt, missing]);
  assert.deepEqual(t.moved, ['x.png']);
  void plain;
});

test('a file another message still links to is not moved', async () => {
  const t = setup();
  t.file('shared.png', 40);
  t.file('late.png', 5);
  t.msg('/uploads/shared.png');
  const later = t.msg('same file again /uploads/shared.png');
  t.msg('/uploads/late.png');
  await trimUploadsToLimit({ db: t.db, maxBytes: 20 * KB, extractPaths, move: t.move });
  assert.ok(t.ids().includes(later));
  assert.deepEqual(t.moved, []);
  assert.ok(fs.existsSync(path.join(t.root, 'shared.png')));
});

test('a message naming someone\'s avatar, an emoji, a sound or the server icon takes only its own attachment', async () => {
  const t = setup();
  for (const f of ['their-avatar.png', 'emoji.png', 'boop.mp3', 'icon.png', 'mine.png']) t.file(f, 20);
  t.db.prepare("INSERT INTO upload_ownership (rel_path, user_id, scope) VALUES ('their-avatar.png', 2, 'profile'), ('mine.png', 1, 'channel')").run();
  t.db.prepare("INSERT INTO users (id, avatar) VALUES (2, '/uploads/their-avatar.png')").run();
  t.db.prepare("INSERT INTO custom_emojis (filename) VALUES ('emoji.png')").run();
  t.db.prepare("INSERT INTO custom_sounds (filename) VALUES ('boop.mp3')").run();
  t.db.prepare("INSERT INTO server_settings (key, value) VALUES ('server_icon', '/uploads/icon.png')").run();
  t.msg('/uploads/their-avatar.png /uploads/emoji.png /uploads/boop.mp3 /uploads/icon.png');
  t.msg('/uploads/mine.png');
  const r = await trimUploadsToLimit({ db: t.db, maxBytes: 10 * KB, extractPaths, move: t.move });
  assert.equal(r.deleted, 2);
  assert.deepEqual(t.moved, ['mine.png']);
  for (const f of ['their-avatar.png', 'emoji.png', 'boop.mp3', 'icon.png']) assert.ok(fs.existsSync(path.join(t.root, f)), f);
});

test('more than 200 files freed at once all move', async () => {
  const t = setup();
  const names = Array.from({ length: 250 }, (_, i) => `f${i}.png`);
  for (const f of names) t.file(f, 1);
  t.msg(names.map(f => `/uploads/${f}`).join(' '));
  await trimUploadsToLimit({ db: t.db, maxBytes: 1, extractPaths, move: t.move });
  assert.equal(t.moved.length, 250);
});

test('a trim over several batches lets the server do other work in between', async () => {
  const t = setup();
  for (let i = 0; i < 201; i++) { t.file(`b${i}.png`, 1); t.msg(`/uploads/b${i}.png`); }
  let left = null;
  setImmediate(() => { left = t.ids().length; });
  await trimUploadsToLimit({ db: t.db, maxBytes: 1, extractPaths, move: t.move });
  assert.equal(left, 1, 'other work ran after the first 200 messages went, before the last one');
  assert.equal(t.moved.length, 201);
});

test('encrypted DM files count, and their message goes (the release trigger moves the file)', async () => {
  const t = setup();
  t.file('dm.bin', 30);
  const dm = t.msg('ciphertext', { e2e: JSON.stringify(['dm.bin']) });
  const r = await trimUploadsToLimit({ db: t.db, maxBytes: 10 * KB, extractPaths, move: t.move });
  assert.equal(r.deleted, 1);
  assert.ok(!t.ids().includes(dm));
  assert.deepEqual(t.moved, [], 'the move is left to the e2e release sweep');
});

test('a poll the limit removes takes its pictures with it', async () => {
  const t = setup();
  t.file('q.png', 10);
  t.file('pic.png', 50);
  // The question names a file too; its picture is named only in poll_data.
  const poll = t.msg('📊 Poll: which? /uploads/q.png', {
    poll: JSON.stringify({ question: 'which? /uploads/q.png', options: ['a', 'b'], images: ['/uploads/pic.png', null] }),
  });
  const r = await trimUploadsToLimit({ db: t.db, maxBytes: 20 * KB, extractPaths, move: t.move });
  assert.equal(r.deleted, 1);
  assert.ok(!t.ids().includes(poll));
  assert.deepEqual(t.moved.sort(), ['pic.png', 'q.png']);
  assert.ok(await uploadsSizeBytes(t.db) <= 20 * KB);
});

test('a poll whose question names no file is still picked for its pictures', async () => {
  const t = setup();
  t.file('pic.png', 50);
  const poll = t.msg('📊 Poll: which?', {
    poll: JSON.stringify({ question: 'which?', options: ['a', 'b'], images: ['/uploads/pic.png', null] }),
  });
  const r = await trimUploadsToLimit({ db: t.db, maxBytes: 20 * KB, extractPaths, move: t.move });
  assert.equal(r.deleted, 1);
  assert.ok(!t.ids().includes(poll));
  assert.deepEqual(t.moved, ['pic.png']);
  assert.ok(await uploadsSizeBytes(t.db) <= 20 * KB);
});

test('under the limit, or with the limit off, nothing happens', async () => {
  const t = setup();
  t.file('a.png', 10);
  const id = t.msg('/uploads/a.png');
  assert.equal((await trimUploadsToLimit({ db: t.db, maxBytes: 20 * KB, extractPaths, move: t.move })).deleted, 0);
  assert.equal((await trimUploadsToLimit({ db: t.db, maxBytes: 0, extractPaths, move: t.move })).deleted, 0);
  assert.deepEqual(t.ids(), [id]);
});
