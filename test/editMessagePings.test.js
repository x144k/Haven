'use strict';

// @everyone, @here and @Role need mention_everyone when a message is edited,
// as when it is sent, so nobody without it can post something harmless and
// edit the ping in afterwards. Nor can markup that sanitizing removes hide
// one from the check, whether sent, edited, or in a thread or poll. Drives
// the SQLite handler and the PostgreSQL preview's edit (here on the SQLite
// driver) without opening a port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-edit-pings-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'edit-pings-test-secret';
delete process.env.HAVEN_DATABASE_URL;
// auth.js and oidc.js start sweeps when loaded, and registering the message
// handlers starts two more. Unref them so the test can finish.
const nativeInterval = global.setInterval;
const timers = [];
const quietIntervals = () => test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeInterval(...args);
  timer.unref();
  timers.push(timer);
  return timer;
});
let db, permissions, registerMessages, createPostgresMessageActions;
const loading = quietIntervals();
try {
  db = require('../src/database').initDatabase();
  permissions = require('../src/socketHandlers/permissions')(db);
  registerMessages = require('../src/socketHandlers/messages');
  ({ createPostgresMessageActions } = require('../src/socketHandlers/postgresMessageActions'));
} finally { loading.mock.restore(); }
test.after(() => {
  timers.forEach(clearInterval);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const addUser = (name, isAdmin = 0) => db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, ?)')
  .run(name, 'fixture', isAdmin).lastInsertRowid;
const member = addUser('member');
const host = addUser('host', 1);
// The stock Member role a new account gets: it may edit, not ping everyone.
db.prepare("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE auto_assign = 1 AND scope = 'server'").run(member);
const code = 'abcd1234';
const channelId = db.prepare("INSERT INTO channels (name, code) VALUES ('general', ?)").run(code).lastInsertRowid;
for (const id of [member, host]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, id);
const post = (userId) => db.prepare("INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, 'harmless')").run(channelId, userId).lastInsertRowid;
const stored = (id) => db.prepare('SELECT content FROM messages WHERE id = ?').get(id).content;

// "Mod" is one of the stock roles, so "@Mod" is a role ping.
const PINGS = '@everyone @here @Mod look';
const SAFE = '@\u200Beveryone @\u200Bhere @\u200BMod look';
// sanitizeText turns this into PINGS. Checked before it, the @ is followed
// by markup and nothing looks like a ping.
const HIDDEN = '@<style></style>everyone @javascript:here @onx="a"Mod look';
const postedAfter = (id) => db.prepare('SELECT content FROM messages WHERE channel_id = ? AND id > ?').all(channelId, id).map(r => r.content);

const io = { to: () => ({ emit() {} }), sockets: { adapter: { rooms: new Map() }, sockets: new Map() } };

function connect(userId, isAdmin) {
  const handlers = {}, errors = [];
  const socket = {
    id: 'socket-' + userId, connected: true, currentChannel: code,
    user: { id: userId, username: 'u' + userId, displayName: 'u' + userId, isAdmin },
    on(event, fn) { handlers[event] = fn; },
    emit(event, data) { if (event === 'error-msg') errors.push(data); },
    join() {}, leave() {},
  };
  const ctx = {
    io, db,
    state: { channelUsers: new Map(), voiceUsers: new Map(), slowModeTracker: new Map() },
    ...permissions,
    automod: { newAccountWaitMinutes: () => 0 },
    floodCheck: () => false, touchVoiceActivity: () => {}, enforceAutomod: () => false,
    parseFerryTarget: () => null, ferryRelay: () => {}, ferryRelayReply: () => {},
    sendPushNotifications: () => {}, fireWebhookCallbacks: () => {},
  };
  const sweeps = quietIntervals();
  try { registerMessages(socket, ctx); } finally { sweeps.mock.restore(); }
  return { socket, handlers, errors };
}

test('an edit cannot add @everyone, @here or a role ping without mention_everyone', () => {
  const { handlers, errors } = connect(member, false);
  const id = post(member);
  handlers['edit-message']({ messageId: id, channelCode: code, content: PINGS });
  assert.deepEqual(errors, []);
  assert.equal(stored(id), SAFE, 'the text stays, the pings do not');
});

test('markup that sanitizing removes cannot hide a ping from the check', () => {
  const { handlers, errors } = connect(member, false);
  const id = post(member);
  handlers['send-message']({ code, content: HIDDEN });
  assert.deepEqual(postedAfter(id), [SAFE], 'on send');
  handlers['edit-message']({ messageId: id, channelCode: code, content: HIDDEN });
  assert.equal(stored(id), SAFE, 'on edit');
  handlers['send-thread-message']({ parentId: id, content: HIDDEN });
  assert.equal(db.prepare('SELECT content FROM messages WHERE thread_id = ?').get(id)?.content, SAFE, 'in a thread');
  const beforePoll = post(member);
  handlers['create-poll']({ question: HIDDEN, options: ['yes', 'no'] });
  assert.deepEqual(postedAfter(beforePoll), [`📊 Poll: ${SAFE}`], 'in a poll');
  assert.deepEqual(errors, []);
});

test('the admin keeps the pings an edit adds', () => {
  const { handlers, errors } = connect(host, true);
  const id = post(host);
  handlers['edit-message']({ messageId: id, channelCode: code, content: PINGS });
  assert.deepEqual(errors, []);
  assert.equal(stored(id), PINGS);
});

test('the PostgreSQL preview edit follows the same rule', async () => {
  const actions = createPostgresMessageActions(io, { withTransaction: fn => fn(db.async) }, async () => [{ id: member }, { id: host }]);
  const as = (userId, isAdmin) => ({ id: 'pg-' + userId, connected: true, currentChannel: code, user: { id: userId, isAdmin }, emit() {}, join() {} });
  const mine = post(member);
  await actions.edit(as(member, false), { messageId: mine, channelCode: code, content: PINGS });
  assert.equal(stored(mine), SAFE);
  await actions.edit(as(member, false), { messageId: mine, channelCode: code, content: HIDDEN });
  assert.equal(stored(mine), SAFE, 'markup cannot hide them either');
  const theirs = post(host);
  await actions.edit(as(host, true), { messageId: theirs, channelCode: code, content: PINGS });
  assert.equal(stored(theirs), PINGS);
});
