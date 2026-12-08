'use strict';

// "Add all members" when making a channel, and a temporary voice channel,
// put in everyone on the server. Like Add all members on a channel that
// already exists, they leave banned accounts out, and guests too unless the
// admin makes the channel: a guest only uses the channels the admin opened
// to guests.
//
//   node --test test/addEveryoneGuests.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-add-everyone-'));
process.env.HAVEN_DATA_DIR = DATA;
delete process.env.HAVEN_DATABASE_URL;
const database = require('../src/database');
const createPermissions = require('../src/socketHandlers/permissions');
const registerChannels = require('../src/socketHandlers/channels');

const db = database.initDatabase();
test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const user = (name, { admin = 0, guest = 0 } = {}) =>
  db.prepare("INSERT INTO users (username, password_hash, is_admin, is_guest) VALUES (?, 'x', ?, ?)").run(name, admin, guest).lastInsertRowid;
const ids = {
  admin: user('ae-admin', { admin: 1 }),
  mod: user('ae-mod'),
  member: user('ae-member'),
  guest: user('ae-guest', { guest: 1 }),
  banned: user('ae-banned'),
};
db.prepare('INSERT INTO bans (user_id, banned_by) VALUES (?, ?)').run(ids.banned, ids.admin);
const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('AE Mod', 50, 'server')").run().lastInsertRowid;
for (const p of ['create_channel', 'invite_users', 'create_temp_channel']) {
  db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role, p);
}
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(ids.mod, role);

// The connected sockets: everyone but the banned account, who cannot connect.
const sockets = new Map();
const connect = (name) => {
  const s = {
    user: { id: ids[name], username: name, isAdmin: name === 'admin', isGuest: name === 'guest' },
    rooms: new Set(), got: [], handlers: {},
    on(ev, fn) { this.handlers[ev] = fn; },
    emit(ev) { this.got.push(ev); },
    join(room) { this.rooms.add(room); },
  };
  sockets.set(name, s);
  return s;
};
const deliver = (pick) => ({ emit: (ev) => { for (const s of sockets.values()) if (pick(s)) s.got.push(ev); } });
const io = {
  sockets: { sockets },
  except: () => deliver(s => !s.user.isBot),
  to: (room) => ({ except: () => deliver(s => s.rooms.has(room) && !s.user.isBot) }),
};
let codes = 0xae000000;
const { userHasPermission } = createPermissions(db);
const ctx = {
  io, db, state: {}, userHasPermission, getUserEffectiveLevel: () => 0, automod: {},
  broadcastChannelLists() {}, generateUniqueSharedCode: () => (++codes).toString(16),
  logAudit() {}, enforceAutomod: () => false,
};
for (const name of ['admin', 'mod', 'member', 'guest']) registerChannels(connect(name), ctx);

const made = (name) => {
  const ch = db.prepare('SELECT id, code FROM channels WHERE name = ?').get(name);
  const members = db.prepare('SELECT user_id FROM channel_members WHERE channel_id = ?').all(ch.id).map(r => r.user_id);
  const has = (who) => members.includes(ids[who]);
  const joined = (who) => sockets.get(who).rooms.has(`channel:${ch.code}`);
  return { has, joined };
};
const clear = () => { for (const s of sockets.values()) s.got = []; };

test("a moderator's Add all members leaves out guests and banned accounts", () => {
  clear();
  sockets.get('mod').handlers['create-channel']({ name: 'ae-town', addAllMembers: true });
  const ch = made('ae-town');
  assert.ok(ch.has('mod') && ch.has('member'), 'the members are in');
  assert.ok(!ch.has('guest'), 'the guest is not');
  assert.ok(!ch.has('banned'), 'the banned account is not');
  assert.ok(ch.joined('member') && sockets.get('member').got.includes('channel-created'));
  assert.ok(!ch.joined('guest'), "the guest's socket is not put in the room");
  assert.ok(!sockets.get('guest').got.includes('channel-created'), 'nor told about it');
});

test("a moderator's temporary voice channel leaves out guests and banned accounts", () => {
  clear();
  sockets.get('mod').handlers['create-temp-channel']({ name: 'ae-hangout' });
  const ch = made('ae-hangout');
  assert.ok(ch.has('mod') && ch.has('member'), 'the members are in');
  assert.ok(!ch.has('guest'), 'the guest is not');
  assert.ok(!ch.has('banned'), 'the banned account is not');
  assert.ok(ch.joined('member') && sockets.get('member').got.includes('temp-channel-created'));
  assert.ok(!ch.joined('guest'), "the guest's socket is not put in the room");
  assert.ok(!sockets.get('guest').got.includes('temp-channel-created'), 'nor told about it');
});

test("the admin's take guests along, but never banned accounts", () => {
  clear();
  sockets.get('admin').handlers['create-channel']({ name: 'ae-lobby', addAllMembers: true });
  sockets.get('admin').handlers['create-temp-channel']({ name: 'ae-stage' });
  for (const name of ['ae-lobby', 'ae-stage']) {
    const ch = made(name);
    assert.ok(ch.has('member') && ch.has('guest'), `${name}: members and the guest are in`);
    assert.ok(ch.joined('guest'), `${name}: the guest's socket is in the room`);
    assert.ok(!ch.has('banned'), `${name}: the banned account is not`);
  }
  assert.ok(sockets.get('guest').got.includes('channel-created') && sockets.get('guest').got.includes('temp-channel-created'));
});

test('a guest the admin let make temporary channels is in their own', () => {
  clear();
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(ids.guest, role);
  sockets.get('guest').handlers['create-temp-channel']({ name: 'ae-guest-room' });
  const ch = made('ae-guest-room');
  assert.ok(ch.has('guest') && ch.joined('guest'), 'the guest who made it is in it');
  assert.ok(sockets.get('guest').got.includes('temp-channel-join-voice'));
  assert.ok(ch.has('member') && !ch.has('banned'));
});
