'use strict';

// @everyone, @here and @Role reach whole groups, so for a member without
// mention_everyone a send puts a zero-width space after the @, which keeps
// the text and stops the ping. An edit goes through the same rule, or a
// member could post "hi" and edit the ping in: edit-message on SQLite
// (src/socketHandlers/messages.js) and the PostgreSQL preview's edit
// (src/socketHandlers/postgresMessageActions.js), run here on SQLite's
// async interface. The seeded roles are Mod (with mention_everyone) and
// Member (without).
//
//   node --test test/editPingSafe.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-edit-pings-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'edit-ping-safe-test-secret';
delete process.env.HAVEN_DATABASE_URL;
const { initDatabase } = require('../src/database');
const db = initDatabase();
const permissions = require('../src/socketHandlers/permissions')(db);

// The handlers and what they load start timers; they must not keep the
// test running.
const nativeInterval = global.setInterval;
const unrefInterval = () => test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeInterval(...args);
  timer.unref();
  return timer;
});
let registerMessages, createPostgresMessageActions;
{
  const mock = unrefInterval();
  try {
    registerMessages = require('../src/socketHandlers/messages');
    ({ createPostgresMessageActions } = require('../src/socketHandlers/postgresMessageActions'));
  } finally { mock.mock.restore(); }
}

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const role = (name) => db.prepare('SELECT id FROM roles WHERE name = ?').get(name).id;
const channel = db.prepare("INSERT INTO channels (name, code) VALUES ('lobby', 'edit0001')").run().lastInsertRowid;
function member(username, roleName) {
  const id = Number(db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'x')").run(username).lastInsertRowid);
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(id, role(roleName));
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel, id);
  return { id, username, displayName: username, isAdmin: false };
}
const mia = member('mia', 'Member');
const max = member('max', 'Mod');
const post = (user, content) => Number(db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(channel, user.id, content).lastInsertRowid);
const saved = (id) => db.prepare('SELECT content FROM messages WHERE id = ?').get(id).content;

const PINGS = 'hi @everyone, @here and @Mod';
const DEFUSED = 'hi @\u200Beveryone, @\u200Bhere and @\u200BMod';

// The real edit-message handler on a socket of the person's own.
function sqliteEdit(user) {
  const handlers = {};
  const events = [];
  const room = { emit: (event, data) => events.push([event, data]) };
  const socket = {
    id: `socket-${user.id}`, user, currentChannel: 'edit0001', connected: true, rooms: new Set(), handshake: { auth: {}, headers: {} },
    on: (event, fn) => { handlers[event] = fn; }, emit: (event, data) => events.push([event, data]), join() {}, leave() {},
  };
  const ctx = {
    io: { to: () => room, sockets: { sockets: new Map(), adapter: { rooms: new Map() } } },
    db, ...permissions,
    state: { channelUsers: new Map(), voiceUsers: new Map(), slowModeTracker: new Map() },
    automod: { newAccountWaitMinutes: () => 0 },
    floodCheck: () => false, touchVoiceActivity: () => {}, enforceAutomod: () => false,
    parseFerryTarget: () => null, ferryRelay: () => {}, ferryRelayReply: () => {},
    sendPushNotifications: () => {}, fireWebhookCallbacks: () => {}, processSlashCommand: () => null,
  };
  const mock = unrefInterval();
  try { registerMessages(socket, ctx); } finally { mock.mock.restore(); }
  return (messageId, content) => {
    events.length = 0;
    handlers['edit-message']({ messageId, channelCode: 'edit0001', content });
    return events.find(([event]) => event === 'message-edited')?.[1];
  };
}

// The preview's edit, with SQLite's async interface standing in for the
// PostgreSQL connection.
function previewEdit(user) {
  const sqlite = { ...db.async, withTransaction: (fn) => fn(db.async) };
  const socket = { id: `socket-${user.id}`, user, currentChannel: 'edit0001', connected: true, emit() {}, join() {} };
  const events = [];
  const io = {
    sockets: { adapter: { rooms: new Map([['channel:edit0001', new Set([socket.id])]]) }, sockets: new Map([[socket.id, socket]]) },
    to: () => ({ emit: (event, data) => events.push([event, data]) }),
  };
  const actions = createPostgresMessageActions(io, sqlite, async () => [{ id: user.id }]);
  return async (messageId, content) => {
    events.length = 0;
    await actions.edit(socket, { messageId, channelCode: 'edit0001', content });
    return events.find(([event]) => event === 'message-edited')?.[1];
  };
}

for (const [name, editAs] of [['SQLite', sqliteEdit], ['the PostgreSQL preview', previewEdit]]) {
  test(`${name}: an edit by a member without mention_everyone cannot add @everyone, @here or @Role`, async () => {
    const id = post(mia, 'hi');
    const sent = await editAs(mia)(id, PINGS);
    assert.ok(sent, 'the edit went out');
    assert.equal(sent.content, DEFUSED, 'as broadcast');
    assert.equal(saved(id), DEFUSED, 'as saved, so a reload shows the same');
    // The pattern the app draws an @everyone chip for no longer matches.
    assert.doesNotMatch(saved(id), /(?<![\w@])@(everyone|here)\b/);
    // A mention of a person is not a group ping.
    await editAs(mia)(id, 'thanks @max');
    assert.equal(saved(id), 'thanks @max');
  });

  test(`${name}: a member with mention_everyone keeps the pings in an edit`, async () => {
    const id = post(max, 'hi');
    assert.equal((await editAs(max)(id, PINGS)).content, PINGS);
    assert.equal(saved(id), PINGS);
  });
}
