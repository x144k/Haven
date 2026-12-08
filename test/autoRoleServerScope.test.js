'use strict';

// Joining a channel by code, or being invited to one, hands out the
// automatic role the way signup does: only a server role. A channel role
// marked automatic was given with no channel, so it counted everywhere.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-auto-role-scope-'));
delete process.env.HAVEN_DATABASE_URL;
const db = require('../src/database').initDatabase();
const registerChannels = require('../src/socketHandlers/channels');

const addUser = (name) => db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(name, 'x').lastInsertRowid;
const roleId = (name) => db.prepare('SELECT id FROM roles WHERE name = ?').get(name).id;
const makeAutomatic = (name) => {
  db.prepare('UPDATE roles SET auto_assign = 0').run();
  db.prepare('UPDATE roles SET auto_assign = 1 WHERE name = ?').run(name);
};
const serverWide = (userId, role) => !!db.prepare('SELECT 1 FROM user_roles WHERE user_id = ? AND role_id = ? AND channel_id IS NULL').get(userId, role);

let code = 0x20000000;
function openChannel(name, members = []) {
  const id = db.prepare('INSERT INTO channels (name, code, created_by) VALUES (?, ?, NULL)').run(name, (++code).toString(16)).lastInsertRowid;
  for (const userId of members) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, userId);
  return db.prepare('SELECT id, code FROM channels WHERE id = ?').get(id);
}

function handlersFor(userId, username) {
  const handlers = {};
  const socket = {
    user: { id: userId, username, displayName: username, isAdmin: false },
    on: (event, fn) => { handlers[event] = fn; },
    emit() {}, join() {},
  };
  const noop = () => {};
  registerChannels(socket, {
    io: { sockets: { sockets: new Map() }, to: () => ({ emit: noop }) },
    db,
    state: { channelUsers: new Map(), voiceUsers: new Map(), activeMusic: new Map(), musicQueues: new Map() },
    userHasPermission: () => false,
    getUserEffectiveLevel: () => 1,
    getEnrichedChannels: () => [],
    roleGateAllows: () => true,
    memberView: { canSeeMember: () => true },
    automod: {},
  });
  return handlers;
}

test('join-channel grants an automatic server role but not an automatic channel role', () => {
  makeAutomatic('Member');
  const first = addUser('joiner-server');
  handlersFor(first, 'joiner-server')['join-channel']({ code: openChannel('lobby').code });
  assert.ok(serverWide(first, roleId('Member')), 'the automatic server role is granted');

  makeAutomatic('Channel Mod');
  const second = addUser('joiner-channel');
  const room = openChannel('hall');
  handlersFor(second, 'joiner-channel')['join-channel']({ code: room.code });
  assert.ok(db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(room.id, second), 'the join went through');
  assert.equal(serverWide(second, roleId('Channel Mod')), false, 'no server-wide row for a channel role');
});

test('invite-to-channel grants an automatic server role but not an automatic channel role', () => {
  const inviter = addUser('inviter');

  makeAutomatic('Member');
  const first = addUser('invited-server');
  handlersFor(inviter, 'inviter')['invite-to-channel']({ targetUserId: first, channelId: openChannel('porch', [inviter]).id });
  assert.ok(serverWide(first, roleId('Member')), 'the automatic server role is granted');

  makeAutomatic('Channel Mod');
  const second = addUser('invited-channel');
  const room = openChannel('attic', [inviter]);
  handlersFor(inviter, 'inviter')['invite-to-channel']({ targetUserId: second, channelId: room.id });
  assert.ok(db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(room.id, second), 'the invite went through');
  assert.equal(serverWide(second, roleId('Channel Mod')), false, 'no server-wide row for a channel role');
});
