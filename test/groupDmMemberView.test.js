'use strict';

// Group DMs follow "View Channel Members" like 1:1 DMs do (#5931). With the
// admin's switch on, someone whose roles lack the permission cannot start a
// group with members, or invite members to a group they are in; a member
// who has it still can, and they can answer that member's invite.
//
//   node --test test/groupDmMemberView.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createMemberView } = require('../src/memberView');
const register = require('../src/socketHandlers/groupE2E');

const ADMIN = 1, MEMBER = 2, NEWBIE = 3, CAROL = 4, DAVE = 5;

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, public_key TEXT, signing_key TEXT, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (id INTEGER PRIMARY KEY, user_id INTEGER);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT, code TEXT UNIQUE, created_by INTEGER, is_dm INTEGER DEFAULT 0, is_group INTEGER DEFAULT 0, key_epoch INTEGER DEFAULT 0, role_gate TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER, PRIMARY KEY (channel_id, user_id));
    CREATE TABLE dm_group_invites (channel_id INTEGER NOT NULL, user_id INTEGER NOT NULL, invited_by INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (channel_id, user_id));
    CREATE TABLE messages (id INTEGER PRIMARY KEY, channel_id INTEGER, user_id INTEGER, content TEXT, type TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  const addUser = db.prepare("INSERT INTO users (id, username, public_key, signing_key) VALUES (?, ?, '{}', '{}')");
  for (const [id, name] of [[ADMIN, 'admin'], [MEMBER, 'member'], [NEWBIE, 'newbie'], [CAROL, 'carol'], [DAVE, 'dave']]) addUser.run(id, name);
  // Everyone shares a public channel, as on a server with a waiting room.
  const lobby = db.prepare("INSERT INTO channels (name, code) VALUES ('lobby', 'lobby000')").run().lastInsertRowid;
  for (const id of [ADMIN, MEMBER, NEWBIE, CAROL, DAVE]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(lobby, id);
  db.prepare("INSERT INTO server_settings (key, value) VALUES ('member_list_needs_permission', 'true')").run();
  return db;
}

// Only the newbie's roles lack View Channel Members.
const userHasPermission = (userId, perm) => perm === 'view_channel_members' && userId !== NEWBIE;

function setup() {
  const db = freshDb();
  const memberView = createMemberView({ db, userHasPermission, roleGateAllows: () => true });
  const io = { of: () => ({ sockets: new Map() }), to: () => ({ emit: () => {} }) };
  let n = 0;
  const generateUniqueSharedCode = () => `g${String(++n).padStart(7, '0')}`;
  const state = {};
  const connect = (id) => {
    const handlers = {};
    const emitted = [];
    const socket = {
      user: { id, username: `u${id}`, displayName: `u${id}`, isAdmin: id === ADMIN },
      on: (ev, fn) => { handlers[ev] = fn; },
      emit: (ev, data) => emitted.push({ ev, data }),
      join: () => {}, leave: () => {},
    };
    register(socket, {
      io, db, generateUniqueSharedCode, state, memberView,
      automod: { newAccountWaitMinutes: () => 0 },
      getUserEffectiveLevel: () => 0,
    });
    const call = (ev, data) => { emitted.length = 0; handlers[ev](data); return emitted.slice(); };
    return { call };
  };
  return { db, memberView, connect };
}

const refusal = (out) => out.find((e) => e.ev === 'error-msg')?.data;

test('someone without View Channel Members cannot start a group with members', () => {
  const { db, connect } = setup();
  const newbie = connect(NEWBIE);
  const out = newbie.call('start-group-dm', { userIds: [MEMBER, CAROL], name: 'Hi' });
  assert.match(String(refusal(out)), /cannot message this person yet/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 1').get().n, 0, 'no group was made');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dm_group_invites').get().n, 0, 'nobody was invited');
});

test('a member who has it starts the group, and the newbie can join it', () => {
  const { db, connect } = setup();
  const member = connect(MEMBER);
  const opened = member.call('start-group-dm', { userIds: [NEWBIE, CAROL], name: 'Crew' }).find((e) => e.ev === 'group-dm-opened');
  assert.ok(opened?.data?.code, 'the member opened a group');
  const newbie = connect(NEWBIE);
  assert.ok(newbie.call('accept-group-dm', { code: opened.data.code }).some((e) => e.ev === 'group-dm-opened'), 'the newbie joins it');

  // From inside that group the newbie still cannot pull in more members.
  const out = newbie.call('invite-group-dm', { code: opened.data.code, userIds: [DAVE] });
  assert.match(String(refusal(out)), /cannot message this person yet/);
  const ch = db.prepare('SELECT id FROM channels WHERE code = ?').get(opened.data.code);
  assert.equal(db.prepare('SELECT 1 FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').get(ch.id, DAVE), undefined, 'dave was not invited');

  // The member can.
  assert.equal(refusal(member.call('invite-group-dm', { code: opened.data.code, userIds: [DAVE] })), undefined);
  assert.ok(db.prepare('SELECT 1 FROM dm_group_invites WHERE channel_id = ? AND user_id = ?').get(ch.id, DAVE), 'dave was invited');
});

test('with the switch off the newbie starts groups as before', () => {
  const { db, memberView, connect } = setup();
  memberView.setHiding(false);
  const out = connect(NEWBIE).call('start-group-dm', { userIds: [MEMBER, CAROL] });
  assert.equal(refusal(out), undefined);
  assert.ok(out.some((e) => e.ev === 'group-dm-opened'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channels WHERE is_dm = 1 AND is_group = 1').get().n, 1);
});
