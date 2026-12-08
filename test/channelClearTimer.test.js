'use strict';

// A channel timer in 'clear' mode deletes the channel's messages every interval,
// so setting one takes delete_message on top of manage_channel_settings, and
// a channel the admin made exempt from cleanup is the admin's to time.
//
//   node --test test/channelClearTimer.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-channel-clear-timer-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'channel-clear-timer-secret';
delete process.env.HAVEN_DATABASE_URL;
const database = require('../src/database');
const createPermissions = require('../src/socketHandlers/permissions');
const registerChannels = require('../src/socketHandlers/channels');

const db = database.initDatabase();
const permissions = createPermissions(db);
const users = {};
for (const [name, admin] of [['admin', 1], ['mod', 0], ['settings', 0]]) {
  users[name] = db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, ?)').run(name, 'x', admin).lastInsertRowid;
}
const makeRole = (name, perms) => {
  const id = db.prepare("INSERT INTO roles (name, scope, level) VALUES (?, 'server', 40)").run(name).lastInsertRowid;
  for (const p of perms) db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, p);
  return id;
};
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(users.mod, makeRole('Mod', ['manage_channel_settings', 'delete_message']));
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(users.settings, makeRole('Settings', ['manage_channel_settings']));
const channel = (name, code, exempt) => {
  const id = db.prepare('INSERT INTO channels (name, code, created_by, cleanup_exempt) VALUES (?, ?, ?, ?)').run(name, code, users.admin, exempt).lastInsertRowid;
  for (const uid of Object.values(users)) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, uid);
  return { id, code };
};
const room = channel('room', 'c1ea0001', 0);
const exempt = channel('kept', 'c1ea0002', 1);

// The real set-channel-expiry handler on a socket that records what it sends.
function connect(name) {
  const handlers = new Map();
  const sent = [];
  const socket = {
    id: `sock-${name}`, user: { id: users[name], username: name, isAdmin: name === 'admin' },
    on: (event, fn) => handlers.set(event, fn), emit: (event, payload) => sent.push({ event, payload }),
    join() {}, leave() {}, rooms: new Set(),
  };
  const io = { to: () => ({ emit() {} }), sockets: { sockets: new Map() } };
  registerChannels(socket, {
    io, db, state: { channelUsers: new Map(), voiceUsers: new Map(), activeMusic: new Map(), musicQueues: new Map() },
    ...permissions, broadcastChannelLists() {}, logAudit() {},
  });
  return {
    setTimer(ch, hours, mode) {
      sent.length = 0;
      handlers.get('set-channel-expiry')({ code: ch.code, hours, mode });
      return sent.find(s => s.event === 'error-msg')?.payload || null;
    },
  };
}
const timer = (ch) => db.prepare('SELECT expires_at, auto_delete_mode FROM channels WHERE id = ?').get(ch.id);
const reset = (ch) => db.prepare("UPDATE channels SET expires_at = NULL, auto_delete_mode = 'delete' WHERE id = ?").run(ch.id);

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('a clear timer takes delete_message as well as channel settings', () => {
  reset(room);
  const err = connect('settings').setTimer(room, 1, 'clear');
  assert.match(String(err), /permission to delete messages/);
  assert.equal(timer(room).expires_at, null, 'no clear timer without delete_message');

  assert.equal(connect('mod').setTimer(room, 1, 'clear'), null);
  assert.equal(timer(room).auto_delete_mode, 'clear');
  assert.ok(timer(room).expires_at, 'a Mod who may delete messages sets one');

  assert.equal(connect('settings').setTimer(room, 0, 'clear'), null, 'turning a timer off needs no more than settings');
  assert.equal(timer(room).expires_at, null);
});

test('only the admin sets a clear timer on a channel exempt from cleanup', () => {
  reset(exempt);
  assert.match(String(connect('mod').setTimer(exempt, 1, 'clear')), /exempt from cleanup/);
  assert.equal(timer(exempt).expires_at, null, 'a Mod cannot time an exempt channel');

  assert.equal(connect('admin').setTimer(exempt, 1, 'clear'), null);
  assert.equal(timer(exempt).auto_delete_mode, 'clear');
  assert.ok(timer(exempt).expires_at, 'the admin can');
});
