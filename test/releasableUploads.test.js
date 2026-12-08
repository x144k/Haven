'use strict';

// Deleting a message takes its files with it, but only the author's own
// attachments that nothing else uses. Naming someone else's avatar, emoji or
// attachment in your own message and deleting it must leave that file alone.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { releasableUploads, uploadUsedOutsideMessages } = require('../src/socketHandlers/helpers');
const { ensureSearchIndex } = require('../src/searchIndex');

function fixture({ searchIndex = true } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE upload_ownership (rel_path TEXT PRIMARY KEY, user_id INTEGER, bytes INTEGER, scope TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY, content TEXT, is_archived INTEGER DEFAULT 0, poll_data TEXT);
    CREATE INDEX idx_messages_poll ON messages(id) WHERE poll_data IS NOT NULL;
    CREATE TABLE users (id INTEGER PRIMARY KEY, avatar TEXT, border TEXT, banner TEXT);
    CREATE TABLE user_personas (id INTEGER PRIMARY KEY, avatar TEXT);
    CREATE TABLE webhooks (id INTEGER PRIMARY KEY, avatar_url TEXT);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, icon TEXT);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE custom_sounds (id INTEGER PRIMARY KEY, filename TEXT);
    CREATE TABLE custom_emojis (id INTEGER PRIMARY KEY, filename TEXT);
    CREATE TABLE stickers (id INTEGER PRIMARY KEY, filename TEXT);
    CREATE TABLE scheduled_messages (id INTEGER PRIMARY KEY, content TEXT);
  `);
  if (searchIndex) ensureSearchIndex(db);
  const own = db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, ?, 0, ?)');
  own.run('mine.png', 1, 'channel');
  own.run('mine-dm.bin', 1, 'dm');
  own.run('theirs.png', 2, 'channel');
  own.run('my-avatar.png', 1, 'profile');
  own.run('reposted.png', 1, 'channel');
  own.run('icon.png', 1, 'channel');
  own.run('boop.mp3', 1, 'channel');
  db.prepare('INSERT INTO messages (content) VALUES (?)').run('look again /uploads/reposted.png');
  db.prepare('INSERT INTO roles (icon) VALUES (?)').run('/uploads/icon.png');
  db.prepare('INSERT INTO custom_sounds (filename) VALUES (?)').run('boop.mp3');
  return db;
}

test('only the author\'s own, unused attachments are released', () => {
  const db = fixture();
  const out = releasableUploads(db, [
    'mine.png', 'mine-dm.bin', 'theirs.png', 'my-avatar.png', 'reposted.png', 'icon.png', 'boop.mp3', 'unknown-legacy.png',
  ], [1]);
  assert.deepEqual(out.sort(), ['mine-dm.bin', 'mine.png']);
});

test('a file someone uses as their banner is kept', () => {
  const db = fixture();
  db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, 1, 0, ?)').run('banner-pic.png', 'channel');
  assert.deepEqual(releasableUploads(db, ['banner-pic.png'], [1]), ['banner-pic.png']);
  db.prepare('INSERT INTO users (banner) VALUES (?)').run('/uploads/banner-pic.png');
  assert.deepEqual(releasableUploads(db, ['banner-pic.png'], [1]), []);
});

test('someone else\'s file is never released, whoever deletes', () => {
  const db = fixture();
  assert.deepEqual(releasableUploads(db, ['theirs.png'], [1]), []);
  assert.deepEqual(releasableUploads(db, ['theirs.png'], [2]), ['theirs.png']);
  assert.deepEqual(releasableUploads(db, ['theirs.png'], [null, undefined]), []);
});

test('a protected message keeps its files, even one posted after the deleted message', () => {
  const db = fixture();
  const sent = db.prepare('INSERT INTO messages (content) VALUES (?)').run('/uploads/mine.png').lastInsertRowid;
  db.prepare('INSERT INTO messages (content, is_archived) VALUES (?, 1)').run('evidence /uploads/mine.png');
  assert.deepEqual(releasableUploads(db, ['mine.png'], [1], { ignoreMessagesAfter: sent }), []);
  db.prepare('UPDATE messages SET is_archived = 0').run();
  assert.deepEqual(releasableUploads(db, ['mine.png'], [1], { ignoreMessagesAfter: sent }), ['mine.png']);
});

test('a file waiting in a scheduled message is kept', () => {
  const db = fixture();
  db.prepare('INSERT INTO scheduled_messages (content) VALUES (?)').run('later\n[file:a.txt](/uploads/mine.png|1 KB)');
  assert.deepEqual(releasableUploads(db, ['mine.png'], [1]), []);
});

test('a poll keeps the pictures its options show', () => {
  const poll = (images) => JSON.stringify({ question: 'Which?', options: ['This', 'That'], multiVote: false, anonymous: false, images });
  for (const searchIndex of [true, false]) {
    const db = fixture({ searchIndex });
    db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, 1, 0, ?)').run('p.png', 'channel');
    db.prepare('INSERT INTO messages (content, poll_data) VALUES (?, ?)').run('📊 Poll: Which?', poll(['/uploads/p.png', null]));
    assert.deepEqual(releasableUploads(db, ['p.png', 'mine.png'], [1]), ['mine.png']);
    assert.deepEqual(releasableUploads(db, ['p.png'], [], { anyOwner: true }), []);
  }
  // As with a link, a poll posted after a self destructing message does not
  // keep that message's file.
  const db = fixture();
  const sent = db.prepare('INSERT INTO messages (content) VALUES (?)').run('/uploads/mine.png').lastInsertRowid;
  db.prepare('INSERT INTO messages (content, poll_data) VALUES (?, ?)').run('📊 Poll: Which?', poll(['/uploads/mine.png']));
  assert.deepEqual(releasableUploads(db, ['mine.png'], [1], { ignoreMessagesAfter: sent }), ['mine.png']);
  // The server makes the index this lookup reads, and a bot's delete or a
  // replaced picture (relocateUnreferencedUploads in server.js) reads polls too.
  const schema = fs.readFileSync(path.join(__dirname, '../src/database.js'), 'utf8');
  assert.match(schema, /CREATE INDEX IF NOT EXISTS idx_messages_poll ON messages\(id\) WHERE poll_data IS NOT NULL/);
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = src.indexOf('async function relocateUnreferencedUploads(');
  const relocate = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(relocate, /OR poll_data IS NOT NULL/);
  assert.match(relocate, /message\.poll_data\b/);
});

test('a delete finds the messages naming a file through the search index, not by reading them all', () => {
  const db = fixture();
  // Keep each lookup on messages with the values it ran with.
  const ran = [];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (!/\bmessages\b/.test(sql)) return stmt;
    const get = stmt.get.bind(stmt);
    stmt.get = (...args) => { ran.push({ sql, args }); return get(...args); };
    return stmt;
  };
  assert.deepEqual(releasableUploads(db, ['mine.png', 'reposted.png'], [1]), ['mine.png']);
  assert.equal(ran.length, 3);
  for (const { sql, args } of ran) {
    const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail);
    // The poll index holds only the messages that are polls.
    assert.deepEqual(plan.filter(step => step.startsWith('SCAN ') && !step.includes('VIRTUAL TABLE') && !step.includes('INDEX idx_messages_poll')), [], plan.join('; '));
  }
});

test('a path the text runs straight on from keeps its file, whichever tokenizer search uses', () => {
  const saved = process.env.HAVEN_SEARCH_TOKENIZER;
  try {
    for (const tokenizer of ['unicode61', 'porter', 'trigram']) {
      process.env.HAVEN_SEARCH_TOKENIZER = tokenizer;
      const db = fixture();
      db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, 1, 0, ?)').run('tax.filing', 'channel');
      db.prepare('INSERT INTO messages (content) VALUES (?)').run('/uploads/mine.png好 and /uploads/tax.filingです');
      assert.deepEqual(releasableUploads(db, ['mine.png', 'tax.filing', 'mine-dm.bin'], [1]), ['mine-dm.bin'], tokenizer);
    }
  } finally {
    if (saved === undefined) delete process.env.HAVEN_SEARCH_TOKENIZER;
    else process.env.HAVEN_SEARCH_TOKENIZER = saved;
  }
});

test('without the search index every message is still read', () => {
  const db = fixture({ searchIndex: false });
  assert.deepEqual(releasableUploads(db, ['mine.png', 'reposted.png'], [1]), ['mine.png']);
});

test('a bot\'s delete or a replaced picture keeps the same files, a scheduled message\'s among them', () => {
  const db = fixture();
  const usedOutsideMessages = uploadUsedOutsideMessages(db);
  assert.equal(usedOutsideMessages('mine.png'), false);
  db.prepare('INSERT INTO scheduled_messages (content) VALUES (?)').run('later\n[file:a.txt](/uploads/mine.png|1 KB)');
  assert.equal(usedOutsideMessages('mine.png'), true);
  assert.equal(usedOutsideMessages('icon.png'), true);
  assert.equal(usedOutsideMessages('boop.mp3'), true);
  // relocateUnreferencedUploads lives in server.js, which cannot be loaded
  // without starting the server, so check that it asks the same question,
  // and reads scheduled messages again where it matches other spellings.
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = src.indexOf('async function relocateUnreferencedUploads(');
  const relocate = src.slice(start, src.indexOf('\n}\n', start));
  assert.match(relocate, /const usedOutsideMessages = uploadUsedOutsideMessages\(db\);/);
  assert.match(relocate, /\|\| usedOutsideMessages\(relPath\);/);
  assert.match(relocate, /SELECT content FROM scheduled_messages WHERE content LIKE '%\/uploads\/%'/);
});

test('a message with no author takes the copies Ferry made, and nothing else', () => {
  const db = fixture();
  db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, NULL, 0, ?)').run('from-discord.png', 'channel');
  assert.deepEqual(releasableUploads(db, ['from-discord.png', 'mine.png', 'unknown-legacy.png'], [null]), ['from-discord.png']);
});

test('a member cannot release a copy Ferry made by naming it', () => {
  const db = fixture();
  db.prepare('INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, NULL, 0, ?)').run('from-discord.png', 'channel');
  assert.deepEqual(releasableUploads(db, ['from-discord.png'], [1]), []);
});
