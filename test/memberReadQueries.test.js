'use strict';

// Per-member reads: a member's channels and permission overrides are found by
// index instead of by reading every row, and a read position is written (and
// echoed to the account's other devices) only when it moves forward.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-member-reads-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase } = require('../src/database');
const createReadPositions = require('../src/db/readPositions');
const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const plan = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' | ');

test('a member\'s channels and permission overrides are found by index', () => {
  const memberships = plan('SELECT channel_id FROM channel_members WHERE user_id = ?', 1);
  assert.match(memberships, /SEARCH channel_members USING COVERING INDEX idx_channel_members_user/);
  const override = plan('SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = ? AND channel_id IS NULL', 1, 'kick_user');
  assert.match(override, /SEARCH user_role_perms USING INDEX idx_user_role_perms_user/);
});

test('a read position moves only forward, and writes nothing when it would not move', async () => {
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (701, 'reader', 'x')").run();
  db.prepare("INSERT INTO users (id, username, password_hash) VALUES (702, 'outsider', 'x')").run();
  const ch = Number(db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('reads', 'read0001', 701)").run().lastInsertRowid);
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, 701)').run(ch);
  const reads = createReadPositions(db);
  const position = () => db.prepare('SELECT last_read_message_id AS id FROM read_positions WHERE user_id = 701 AND channel_id = ?').get(ch).id;

  assert.equal((await reads.markRead(701, 'read0001', 10)).changes, 1, 'the first receipt is stored');
  assert.equal((await reads.markRead(701, 'read0001', 25)).changes, 1, 'a newer one moves it');
  assert.equal(position(), 25);
  assert.equal((await reads.markRead(701, 'read0001', 25)).changes, 0, 'the same receipt again changes nothing');
  assert.equal((await reads.markRead(701, 'read0001', 12)).changes, 0, 'an older receipt changes nothing');
  assert.equal(position(), 25);
  assert.equal((await reads.advance(701, ch, 30)).changes, 1, 'sending a message moves it on');
  assert.equal(position(), 30);
  assert.equal((await reads.markRead(702, 'read0001', 40)).changes, 0, 'a non-member stores nothing');
});
