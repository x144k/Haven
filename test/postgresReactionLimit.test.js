'use strict';

// The PostgreSQL preview's react() takes up to 20 different emoji on a
// message, like the SQLite handler, and anyone may still add one that is
// already there. Drives the preview (here on the SQLite driver) without
// opening a port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-pg-reactions-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'pg-reactions-test-secret';
delete process.env.HAVEN_DATABASE_URL;
const db = require('../src/database').initDatabase();
const { createPostgresMessageActions } = require('../src/socketHandlers/postgresMessageActions');
test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const addUser = (name) => db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'fixture')").run(name).lastInsertRowid;
const alice = addUser('alice');
const bob = addUser('bob');
const code = 'abcd1234';
const channelId = db.prepare("INSERT INTO channels (name, code) VALUES ('general', ?)").run(code).lastInsertRowid;
for (const id of [alice, bob]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, id);
const messageId = db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'react to this')")
  .run(channelId, alice).lastInsertRowid;

// Bob's socket is in the channel's room, so every broadcast reaches it.
const sent = [];
const io = {
  to: () => ({ emit: (event, data) => sent.push(data) }),
  sockets: {
    adapter: { rooms: new Map([['channel:' + code, new Set(['bob'])]]) },
    sockets: new Map([['bob', { user: { id: bob } }]]),
  },
};
const actions = createPostgresMessageActions(io, { withTransaction: fn => fn(db.async) }, async () => [{ id: alice }, { id: bob }]);
const as = (userId) => ({ id: 'pg-' + userId, connected: true, user: { id: userId, isAdmin: false }, emit() {}, join() {} });

test('the PostgreSQL preview takes 20 different reactions, and more people can join one', async () => {
  // Digits pass for emoji, so these cost a flooder nothing.
  const emoji = Array.from({ length: 21 }, (_, i) => String(i));
  for (const e of emoji.slice(0, 20)) await actions.react(as(bob), { messageId, emoji: e }, true);
  assert.equal(sent.at(-1).reactions.length, 20, 'the first 20 landed');

  const before = sent.length;
  await assert.rejects(actions.react(as(bob), { messageId, emoji: emoji[20] }, true),
    { message: 'Messages are limited to 20 different reactions' });
  assert.equal(sent.length, before, 'the 21st did not go out to the channel');

  await actions.react(as(alice), { messageId, emoji: emoji[0] }, true);
  const { reactions } = sent.at(-1);
  assert.deepEqual([...new Set(reactions.map(r => r.emoji))], emoji.slice(0, 20));
  assert.deepEqual(reactions.filter(r => r.emoji === emoji[0]).map(r => r.user_id), [bob, alice]);
});
