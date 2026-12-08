'use strict';

// Channel invites follow "View Channel Members" like DMs do (#5931). With
// the admin's switch on, someone whose roles lack the permission cannot
// invite a member into a channel, nor learn from the answer whether that
// member is already in it; a member who has it still can.
//
//   node --test test/channelInviteMemberView.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-invite-member-view-'));
process.env.HAVEN_DATA_DIR = DATA;
delete process.env.HAVEN_DATABASE_URL;
const database = require('../src/database');
const { createMemberView } = require('../src/memberView');
const register = require('../src/socketHandlers/channels');

const db = database.initDatabase();
test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});
db.prepare("UPDATE server_settings SET value = 'true' WHERE key = 'member_list_needs_permission'").run();

let n = 0;
const addUser = (name) => db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(`${name}${++n}`, 'x').lastInsertRowid;
let code = 0x30000000;
function openChannel(name, members) {
  const id = db.prepare('INSERT INTO channels (name, code) VALUES (?, ?)').run(name, (++code).toString(16)).lastInsertRowid;
  for (const userId of members) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, userId);
  return id;
}
const inChannel = (channelId, userId) => !!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId);

function setup() {
  const member = addUser('member'), newbie = addUser('newbie'), carol = addUser('carol');
  // Only the newbie's roles lack View Channel Members.
  const userHasPermission = (userId, perm) => perm === 'view_channel_members' && userId !== newbie;
  const memberView = createMemberView({ db, userHasPermission, roleGateAllows: () => true });
  // Everyone shares the lobby, as on a server with a waiting room. Carol is
  // not in the hall.
  const lobby = openChannel('lobby', [member, newbie, carol]);
  const hall = openChannel('hall', [member, newbie]);
  const connect = (id) => {
    const handlers = {};
    const emitted = [];
    const socket = {
      user: { id, username: `u${id}`, displayName: `u${id}`, isAdmin: false },
      on: (ev, fn) => { handlers[ev] = fn; },
      emit: (ev, data) => emitted.push({ ev, data }),
      join: () => {},
    };
    register(socket, {
      io: { sockets: { sockets: new Map() }, to: () => ({ emit: () => {} }) },
      db, memberView, userHasPermission,
      state: { channelUsers: new Map(), voiceUsers: new Map(), activeMusic: new Map(), musicQueues: new Map() },
      getUserEffectiveLevel: () => 0,
      getEnrichedChannels: () => [],
      roleGateAllows: () => true,
      automod: {},
    });
    const call = (ev, data) => { emitted.length = 0; handlers[ev](data); return emitted.slice(); };
    return { call };
  };
  return { member, newbie, carol, lobby, hall, memberView, connect };
}

const refusal = (out) => out.find((e) => e.ev === 'error-msg')?.data;

test('someone without View Channel Members cannot invite a member to a channel', () => {
  const { newbie, carol, lobby, hall, connect } = setup();
  const out = connect(newbie).call('invite-to-channel', { targetUserId: carol, channelId: hall });
  assert.match(String(refusal(out)), /cannot invite this person yet/);
  assert.equal(inChannel(hall, carol), false, 'carol was not put in the hall');

  // Nor does an invite to a channel she is already in say so.
  const again = connect(newbie).call('invite-to-channel', { targetUserId: carol, channelId: lobby });
  assert.match(String(refusal(again)), /cannot invite this person yet/);
});

test('a member who has it invites them as before', () => {
  const { member, carol, hall, connect } = setup();
  const out = connect(member).call('invite-to-channel', { targetUserId: carol, channelId: hall });
  assert.equal(refusal(out), undefined);
  assert.ok(inChannel(hall, carol), 'carol is in the hall');
});

test('with the switch off the newbie invites as before', () => {
  const { newbie, carol, hall, memberView, connect } = setup();
  memberView.setHiding(false);
  const out = connect(newbie).call('invite-to-channel', { targetUserId: carol, channelId: hall });
  assert.equal(refusal(out), undefined);
  assert.ok(inChannel(hall, carol), 'carol is in the hall');
});
