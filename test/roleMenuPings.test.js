'use strict';

// A role menu goes out as a message, and the app sounds a mention for
// @everyone, @here or one of your roles in a new message's text. So a
// menu's title, its role lines and its edited text need mention_everyone
// for those, as a message does: someone who may hand out roles but not
// ping everyone gets the zero-width space after the @. Drives the role
// handlers without opening a port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-role-menu-pings-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'role-menu-pings-test-secret';
delete process.env.HAVEN_DATABASE_URL;
const db = require('../src/database').initDatabase();
const permissions = require('../src/socketHandlers/permissions')(db);
const registerRoles = require('../src/socketHandlers/roles');
test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const addUser = (name, isAdmin = 0) => db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, ?)')
  .run(name, 'fixture', isAdmin).lastInsertRowid;
const addRole = (name, level, perms) => {
  const id = db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, ?, 'server')").run(name, level).lastInsertRowid;
  for (const p of perms) db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, p);
  return id;
};
// Lead may hand out roles but not ping everyone; Fan is what its menus offer.
// Keeper may make roles too, and may not ping everyone either.
const lead = addUser('lead');
const keeper = addUser('keeper');
const host = addUser('host', 1);
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(lead, addRole('Lead', 30, ['promote_user']));
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(keeper, addRole('Keeper', 30, ['manage_roles']));
const fan = addRole('Fan', 5, []);
const code = 'abcd1234';
const channelId = db.prepare("INSERT INTO channels (name, code) VALUES ('general', ?)").run(code).lastInsertRowid;
for (const id of [lead, keeper, host]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channelId, id);

// "Mod" is one of the stock roles, so "@Mod" is a role ping.
const PINGS = '@everyone @here @Mod look';
const SAFE = '@\u200Beveryone @\u200Bhere @\u200BMod look';
const ROLES = [{ roleId: fan, emoji: '🔥' }];

// A reader in the channel, to see what the app is sent.
const sent = [];
const reader = { user: { id: host }, rooms: new Set([`channel:${code}`]), emit: (event, data) => sent.push({ event, data }) };
const io = { to: () => ({ emit: (event, data) => sent.push({ event, data }) }), sockets: { sockets: new Map([['reader', reader]]) } };

function ask(userId, isAdmin, event, data) {
  const handlers = {};
  const socket = { id: 'socket-' + userId, user: { id: userId, isAdmin }, on: (ev, fn) => { handlers[ev] = fn; }, emit() {} };
  registerRoles(socket, {
    io, db, state: { channelUsers: new Map() }, ...permissions,
    automod: { newAccountWaitMinutes: () => 0 }, enforceAutomod: () => false,
  });
  return new Promise((resolve) => handlers[event](data, resolve));
}
const stored = (messageId) => ({
  title: db.prepare('SELECT title FROM role_menus WHERE message_id = ?').get(messageId).title,
  content: db.prepare('SELECT content FROM messages WHERE id = ?').get(messageId).content,
});
const lastSent = (event) => sent.filter(s => s.event === event).pop()?.data;

test('a menu title cannot ping @everyone, @here or a role without mention_everyone', async () => {
  const res = await ask(lead, false, 'create-role-menu', { code, title: PINGS, roles: ROLES });
  assert.ok(res.success, JSON.stringify(res));
  assert.deepEqual(stored(res.messageId), { title: SAFE, content: `🎭 ${SAFE}\n🔥  Fan` }, 'the text stays, the pings do not');
  assert.equal(lastSent('new-message').message.content, `🎭 ${SAFE}\n🔥  Fan`, 'nor does the copy the app is sent');
});

test('nor can an edit put them into the menu text', async () => {
  const { messageId } = await ask(lead, false, 'create-role-menu', { code, title: 'Pick', roles: ROLES });
  const res = await ask(lead, false, 'update-role-menu', { messageId, roles: ROLES, content: PINGS });
  assert.ok(res.success, JSON.stringify(res));
  assert.equal(stored(messageId).content, SAFE);
  assert.equal(lastSent('message-edited').content, SAFE);
});

test('nor can a role named for a ping put one into the role lines', async () => {
  // create-role takes any name of 1 to 30 characters.
  const everyone = await ask(keeper, false, 'create-role', { name: '@everyone', level: 5 });
  const mod = await ask(keeper, false, 'create-role', { name: '@Mod', level: 5 });
  assert.ok(everyone.success && mod.success, JSON.stringify([everyone, mod]));
  const roles = [{ roleId: everyone.roleId, emoji: '🎉' }, { roleId: mod.roleId, emoji: '🌟' }];
  const lines = '🎭 Pick\n🎉  @​everyone\n🌟  @​Mod';
  const res = await ask(keeper, false, 'create-role-menu', { code, title: 'Pick', roles });
  assert.ok(res.success, JSON.stringify(res));
  assert.equal(stored(res.messageId).content, lines);
  assert.equal(lastSent('new-message').message.content, lines);
  // An edit with no text of its own builds the same lines again.
  const edited = await ask(keeper, false, 'update-role-menu', { messageId: res.messageId, roles });
  assert.ok(edited.success, JSON.stringify(edited));
  assert.equal(lastSent('message-edited').content, lines);
});

test('the admin keeps the pings in a menu', async () => {
  const made = await ask(host, true, 'create-role-menu', { code, title: PINGS, roles: ROLES });
  assert.ok(made.success, JSON.stringify(made));
  assert.equal(stored(made.messageId).title, PINGS);
  const edited = await ask(host, true, 'update-role-menu', { messageId: made.messageId, roles: ROLES, content: PINGS });
  assert.ok(edited.success, JSON.stringify(edited));
  assert.equal(stored(made.messageId).content, PINGS);
});
