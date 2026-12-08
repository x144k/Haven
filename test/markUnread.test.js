'use strict';
// Mark Unread on a message moves the member's read position back to the
// message before it, the one write that moves it backwards, and tells every
// device of that account how many messages are unread now. A read after it
// moves the position forward again as before. Like get-messages, it tells
// nothing of a channel behind a role gate the account fails, nor of a group
// DM's messages from before the account joined. Runs the real mark-unread
// and mark-read handlers on a fresh database, without a server.
//
//   node --test test/markUnread.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-mark-unread-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase } = require('../src/database');
const register = require('../src/socketHandlers/messages');
const createReadPositions = require('../src/db/readPositions');
const createChannelLists = require('../src/socketHandlers/channelList');
const { roleGateAllows } = require('../src/roleGate');

const db = initDatabase();
const readPositions = createReadPositions(db);
test.after(() => {
  // Registering the handlers starts two sweeps that would keep the test running.
  clearInterval(global.__havenBurnSweep);
  clearInterval(global.__havenScheduleSweep);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
});

// alice (1) and bob (2) are in #general and their DM; carol (3), an admin,
// is in neither. dave (4) comes into the group DM late.
db.prepare("INSERT INTO users (id, username, password_hash, is_admin) VALUES (1, 'alice', 'x', 0), (2, 'bob', 'x', 0), (3, 'carol', 'x', 1), (4, 'dave', 'x', 0)").run();
const channel = (code, dm = 0) => {
  const id = db.prepare('INSERT INTO channels (name, code, created_by, is_dm) VALUES (?, ?, 1, ?)').run(code, code, dm).lastInsertRowid;
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, 1), (?, 2)').run(id, id);
  return id;
};
const post = (channelId, userId, extra = {}) => db.prepare('INSERT INTO messages (channel_id, user_id, content, type, thread_id) VALUES (?, ?, ?, ?, ?)')
  .run(channelId, userId, 'hi', extra.type || null, extra.thread || null).lastInsertRowid;
const position = (userId, channelId) => db.prepare('SELECT last_read_message_id AS id FROM read_positions WHERE user_id = ? AND channel_id = ?').get(userId, channelId)?.id;

const general = channel('a0000001');
const dm = channel('d0000001', 1);
// #general: ten messages from bob, then two of alice's, a thread reply, a
// notice and three more from bob.
const g = [];
for (let i = 0; i < 10; i++) g.push(post(general, 2));
post(general, 1);
post(general, 1);
const reply = post(general, 2, { thread: g[2] });
const notice = post(general, 2, { type: 'notice' });
const late = [post(general, 2), post(general, 2), post(general, 2)];
const latest = late[2];
const d = [post(dm, 2), post(dm, 1), post(dm, 2), post(dm, 2)];
// #staff needs a role that alice holds and bob, still a member, does not.
const staff = channel('b0000001');
const role = db.prepare("INSERT INTO roles (name, level) VALUES ('Staff', 10)").run().lastInsertRowid;
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (1, ?)').run(role);
db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'any', roles: [role] }), staff);
const s = [post(staff, 2), post(staff, 2), post(staff, 2)];
// A group DM: alice and bob wrote three messages, then dave joined, then
// bob wrote three more.
const group = db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_group) VALUES ('group', 'e0000001', 1, 1, 1)").run().lastInsertRowid;
db.prepare("INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, 1, '2026-01-01 00:00:00'), (?, 2, '2026-01-01 00:00:00'), (?, 4, '2026-06-01 00:00:00')").run(group, group, group);
const groupPost = (userId, at) => db.prepare('INSERT INTO messages (channel_id, user_id, content, created_at) VALUES (?, ?, ?, ?)').run(group, userId, 'hi', at).lastInsertRowid;
const before = [groupPost(1, '2026-05-01 00:00:00'), groupPost(2, '2026-05-02 00:00:00'), groupPost(1, '2026-05-03 00:00:00')];
const after = [groupPost(2, '2026-06-02 00:00:00'), groupPost(2, '2026-06-03 00:00:00'), groupPost(2, '2026-06-04 00:00:00')];
// The sidebar's count (channelList.js), to hold Mark Unread's to.
const lists = createChannelLists({ db, userHasPermission: () => false, roleGateAllows: (userId, ch) => roleGateAllows(db, userId, ch) });
const badge = (userId, code) => lists.getEnrichedChannels(userId, false).find((ch) => ch.code === code).unreadCount;

// Every connected socket, as io.sockets.sockets holds them, and what each
// was sent.
const connected = new Map();
const io = { sockets: { sockets: connected }, to: () => ({ emit() {} }) };
function connect(userId) {
  const handlers = {};
  const sent = [];
  const socket = {
    id: 's' + (connected.size + 1),
    user: { id: userId, username: ['', 'alice', 'bob', 'carol', 'dave'][userId], isAdmin: userId === 3 },
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, data) => sent.push([ev, data]),
    join() {}, leave() {},
  };
  register(socket, { io, db, state: { slowModeTracker: new Map() }, roleGateAllows: (id, ch) => roleGateAllows(db, id, ch), getChannelRoleChain: () => [] });
  connected.set(socket.id, socket);
  const reads = () => sent.splice(0).filter(([ev]) => ev === 'channel-read').map(([, data]) => data);
  return { send: (ev, data) => handlers[ev](data), reads };
}
const alice = connect(1);
const alicePhone = connect(1);
const bob = connect(2);
const carol = connect(3);
const dave = connect(4);
const quiet = () => [alice, alicePhone, bob, carol, dave].forEach((socket) => socket.reads());

test('Mark Unread moves the read position back to the message before, and a read moves it forward again', async () => {
  await alice.send('mark-read', { code: 'a0000001', messageId: latest });
  assert.equal(position(1, general), latest);
  await alice.send('mark-unread', { code: 'a0000001', messageId: g[6] });
  assert.equal(position(1, general), g[5]);
  // The forward-only rule still holds for reads: an older one changes nothing.
  await alice.send('mark-read', { code: 'a0000001', messageId: g[3] });
  assert.equal(position(1, general), g[5]);
  await alice.send('mark-read', { code: 'a0000001', messageId: latest });
  assert.equal(position(1, general), latest);
  // Mark Unread can also go back from a position that is behind.
  await alice.send('mark-unread', { code: 'a0000001', messageId: late[0] });
  await alice.send('mark-unread', { code: 'a0000001', messageId: g[8] });
  assert.equal(position(1, general), g[7]);
});

test('every device of the account hears the new position and how many are unread, counted as for the badge', async () => {
  quiet();
  await alice.send('mark-unread', { code: 'a0000001', messageId: g[6] });
  // g[6] to g[9] and the last three; not alice's own two, the thread reply
  // or the notice.
  const expected = [{ channelCode: 'a0000001', messageId: g[5], unreadCount: 7 }];
  assert.deepEqual(alice.reads(), expected, 'the device that asked is told too');
  assert.deepEqual(alicePhone.reads(), expected, 'the account\'s other device is told');
  assert.deepEqual(bob.reads(), [], 'another account is never told');
  assert.equal(badge(1, 'a0000001'), 7);
  // Picking a message that follows a thread reply and a notice goes back
  // to the last top-level message before it, whatever its type.
  await alice.send('mark-unread', { code: 'a0000001', messageId: late[0] });
  assert.deepEqual(alicePhone.reads(), [{ channelCode: 'a0000001', messageId: notice, unreadCount: 3 }]);
  // The first message in the channel: everything is unread.
  await alice.send('mark-unread', { code: 'a0000001', messageId: g[0] });
  assert.deepEqual(alicePhone.reads(), [{ channelCode: 'a0000001', messageId: 0, unreadCount: 13 }]);
  assert.equal(position(1, general), 0);
});

test('it works in a DM', async () => {
  quiet();
  await bob.send('mark-read', { code: 'd0000001', messageId: d[3] });
  await bob.send('mark-unread', { code: 'd0000001', messageId: d[1] });
  assert.equal(position(2, dm), d[0]);
  // d[1] is alice's, d[2] and d[3] are bob's own: alice's is the one unread.
  assert.deepEqual(bob.reads().at(-1), { channelCode: 'd0000001', messageId: d[0], unreadCount: 1 });
  assert.equal(badge(2, 'd0000001'), 1);
});

test('it is refused, writing and telling nothing, to anyone who is not a member, admins included', async () => {
  quiet();
  await carol.send('mark-unread', { code: 'a0000001', messageId: g[6] });
  await carol.send('mark-unread', { code: 'd0000001', messageId: d[1] });
  assert.equal(position(3, general), undefined);
  assert.equal(position(3, dm), undefined);
  assert.deepEqual(carol.reads(), []);
});

test('it is refused, writing and telling nothing, to a member who fails the channel\'s role gate, as get-messages refuses them', async () => {
  db.prepare('INSERT INTO read_positions (user_id, channel_id, last_read_message_id) VALUES (2, ?, ?)').run(staff, s[2]);
  quiet();
  await bob.send('mark-unread', { code: 'b0000001', messageId: s[1] });
  assert.equal(position(2, staff), s[2]);
  assert.deepEqual(bob.reads(), []);
  // alice holds the role.
  await alice.send('mark-unread', { code: 'b0000001', messageId: s[1] });
  assert.deepEqual(alice.reads(), [{ channelCode: 'b0000001', messageId: s[0], unreadCount: 2 }]);
});

test('in a group DM it tells nothing of the messages from before the member joined', async () => {
  db.prepare('INSERT INTO read_positions (user_id, channel_id, last_read_message_id) VALUES (4, ?, ?)').run(group, after[2]);
  quiet();
  // Messages dave was never shown.
  for (const messageId of before) await dave.send('mark-unread', { code: 'e0000001', messageId });
  assert.equal(position(4, group), after[2]);
  assert.deepEqual(dave.reads(), []);
  // The first one he was shown: all he can see is unread, and the position
  // names none of the messages from before he joined.
  await dave.send('mark-unread', { code: 'e0000001', messageId: after[0] });
  assert.deepEqual(dave.reads(), [{ channelCode: 'e0000001', messageId: 0, unreadCount: 3 }]);
  assert.equal(badge(4, 'e0000001'), 3);
  await dave.send('mark-unread', { code: 'e0000001', messageId: after[1] });
  assert.deepEqual(dave.reads(), [{ channelCode: 'e0000001', messageId: after[0], unreadCount: 2 }]);
  assert.equal(badge(4, 'e0000001'), 2);
  // Those who were there from the start go back past the day he joined.
  await alice.send('mark-unread', { code: 'e0000001', messageId: after[0] });
  assert.deepEqual(alice.reads(), [{ channelCode: 'e0000001', messageId: before[2], unreadCount: 3 }]);
});

test('it is refused for a message that is not a top-level one of that channel, and for malformed requests', async () => {
  await alice.send('mark-read', { code: 'a0000001', messageId: latest });
  quiet();
  // A DM message named with #general's code, a thread reply, a message
  // that does not exist.
  for (const messageId of [d[1], reply, latest + 1000]) await alice.send('mark-unread', { code: 'a0000001', messageId });
  for (const messageId of [0, -1, '5', null, 1.5]) await alice.send('mark-unread', { code: 'a0000001', messageId });
  for (const data of [null, 'a0000001', { code: "bad';--", messageId: g[6] }, { code: 'ffffffff', messageId: g[6] }]) await alice.send('mark-unread', data);
  assert.equal(position(1, general), latest);
  assert.deepEqual([...alice.reads(), ...alicePhone.reads()], []);
});

test('readPositions.markUnread answers with the new position and the count, or null when nothing was written', async () => {
  assert.deepEqual(await readPositions.markUnread(1, 'a0000001', late[1]), { messageId: late[0], unreadCount: 2 });
  assert.equal(await readPositions.markUnread(3, 'a0000001', late[1]), null);
  assert.equal(await readPositions.markUnread(1, 'a0000001', d[1]), null);
});
