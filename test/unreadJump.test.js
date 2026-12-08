'use strict';
// A full first page that has nothing at or before the last message read on
// it now says how many messages are unread, which is the first and when it
// was sent, so the client can offer a jump back there. Counted as for the
// sidebar badge: not your own messages, thread replies or notices. Runs the
// real get-messages handler on a fresh database, without a server.
//
//   node --test test/unreadJump.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-unread-jump-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase } = require('../src/database');
const register = require('../src/socketHandlers/messages');

const db = initDatabase();
test.after(() => {
  // Registering the handlers starts two sweeps that would keep the test running.
  clearInterval(global.__havenBurnSweep);
  clearInterval(global.__havenScheduleSweep);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'alice', 'x'), (2, 'bob', 'x')").run();
const channel = (code, { forum = false } = {}) => {
  const id = db.prepare('INSERT INTO channels (name, code, created_by, is_forum) VALUES (?, ?, 1, ?)').run(code, code, forum ? 1 : 0).lastInsertRowid;
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, 1), (?, 2)').run(id, id);
  return id;
};
// One message a minute from 09:00 on 1 December.
const post = (channelId, userId, n, extra = {}) => {
  const at = new Date(Date.UTC(2026, 11, 1, 9, 0) + n * 60000).toISOString().replace('T', ' ').slice(0, 19);
  return db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at, type, thread_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(channelId, userId, `m${n}`, at, extra.type || null, extra.thread || null).lastInsertRowid;
};
const readUpTo = (channelId, id) => db.prepare(
  'INSERT INTO read_positions (user_id, channel_id, last_read_message_id) VALUES (1, ?, ?) ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read_message_id = excluded.last_read_message_id'
).run(channelId, id);

// Alice's socket: what get-messages sends back.
function ask(data) {
  const handlers = {};
  const emitted = [];
  const socket = {
    id: 's1',
    user: { id: 1, username: 'alice', displayName: 'alice', isAdmin: false },
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, d) => emitted.push([ev, d]),
    join() {}, leave() {},
  };
  register(socket, { io: { to: () => ({ emit() {} }) }, db, state: { slowModeTracker: new Map() }, roleGateAllows: () => true, getChannelRoleChain: () => [] });
  handlers['get-messages'](data);
  const found = emitted.find(([ev]) => ev === 'message-history');
  assert.ok(found, JSON.stringify(emitted));
  return found[1];
}

// A busy channel: alice read the first 20 messages, then 180 more came,
// among them 10 of her own and a notice, and 5 thread replies.
const busy = channel('b0000001');
const ids = [];
for (let n = 1; n <= 200; n++) ids.push(post(busy, n % 18 === 0 ? 1 : 2, n, n === 150 ? { type: 'notice' } : {}));
for (let n = 201; n <= 205; n++) post(busy, 2, n, { thread: ids[30] });
readUpTo(busy, ids[19]);

test('a first page past the last message read says how many are unread and since when', () => {
  const page = ask({ code: 'b0000001' });
  assert.equal(page.messages.length, 80);
  assert.equal(page.lastReadMessageId, ids[19]);
  // 180 after it: 10 are alice's (every 18th), one is a notice.
  assert.equal(page.unreadCount, 169);
  assert.equal(page.unreadFirstId, ids[20]);
  assert.equal(page.unreadSince, '2026-12-01T09:21:00Z');
});

test('with the last message read deleted since, the jump still has the first unread message to go to', () => {
  const gone = channel('e0000001');
  const sent = [];
  for (let n = 1; n <= 120; n++) sent.push(post(gone, 2, n));
  readUpTo(gone, sent[9]);
  db.prepare('DELETE FROM messages WHERE id = ?').run(sent[9]);
  const page = ask({ code: 'e0000001' });
  assert.equal(page.unreadCount, 110);
  assert.equal(page.unreadFirstId, sent[10]);
  assert.equal(page.unreadSince, '2026-12-01T09:11:00Z');
});

test('a page that holds the last message read, or a channel never read, says nothing more', () => {
  readUpTo(busy, ids[159]);
  assert.equal('unreadCount' in ask({ code: 'b0000001' }), false);
  readUpTo(busy, 0);
  assert.equal('unreadCount' in ask({ code: 'b0000001' }), false);
  readUpTo(busy, ids[19]);
});

test('older, newer and jump pages say nothing more', () => {
  for (const extra of [{ before: ids[150] }, { after: ids[100] }, { around: ids[19] }]) {
    assert.equal('unreadCount' in ask({ code: 'b0000001', ...extra }), false, JSON.stringify(extra));
  }
});

test('a short channel, where the first page goes back to the start, says nothing more', () => {
  const quiet = channel('c0000001');
  const first = post(quiet, 2, 1);
  for (let n = 2; n <= 50; n++) post(quiet, 2, n);
  readUpTo(quiet, first);
  // With the last message read gone, all 49 on the page are unread, but the
  // page holds the whole channel and the client draws no line over it.
  db.prepare('DELETE FROM messages WHERE id = ?').run(first);
  const page = ask({ code: 'c0000001' });
  assert.equal(page.messages.length, 49);
  assert.equal('unreadCount' in page, false);
});

test('a forum, which lists topics, says nothing more', () => {
  const forum = channel('f0000001', { forum: true });
  for (let n = 1; n <= 100; n++) post(forum, 2, n);
  readUpTo(forum, 1);
  assert.equal('unreadCount' in ask({ code: 'f0000001' }), false);
});

test('more than 1000 unread stops counting at 1000, as the sidebar badge does', () => {
  const flood = channel('d0000001');
  const first = post(flood, 2, 0);
  const insert = db.transaction(() => { for (let n = 1; n <= 1100; n++) post(flood, 2, n); });
  insert();
  readUpTo(flood, first);
  const page = ask({ code: 'd0000001' });
  assert.equal(page.unreadCount, 1000);
  assert.equal(page.unreadSince, '2026-12-01T09:01:00Z');
});
