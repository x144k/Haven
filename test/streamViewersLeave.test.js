'use strict';

// Who is watching a screen share. Leave, joining another room, a dropped
// connection and a moderator's Voice Kick each tell the call and the channel
// that the viewer has gone, under the event clients listen for. Leaving used
// to send one nobody listened for, so a viewer who had left stayed
// "watching". A client asking for voice counts also hears who is live in
// each room it can see, so the sidebar can show LIVE.
//
// No port is opened: the real socket layer runs against fake sockets.
//
//   node --test test/streamViewersLeave.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-stream-viewers-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'stream-viewers-secret';
delete process.env.HAVEN_DATABASE_URL;

const { Server } = require('socket.io');
const db = require('../src/database').initDatabase();

// Everything the server sends to a room, and to a single socket.
const sent = [];
const io = new Server();
io.to = (room) => {
  const rooms = [room];
  const chain = {
    to(next) { rooms.push(next); return chain; },
    except() { return chain; },
    emit(event, payload) { sent.push({ rooms, event, payload }); return true; },
  };
  return chain;
};

// The socket layer starts sweeps, some of them as sockets connect; stop them
// all so the file can exit.
const timers = [];
const realSetInterval = global.setInterval;
global.setInterval = (...args) => { const timer = realSetInterval(...args); timers.push(timer); return timer; };
require('../src/socketHandlers').setupSocketHandlers(io, db, { isIpBanned: () => false });
test.after(() => {
  global.setInterval = realSetInterval;
  for (const timer of timers) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const user = (name, admin = 0) => db.prepare("INSERT INTO users (username, password_hash, is_admin) VALUES (?, 'x', ?)").run(name, admin).lastInsertRowid;
const alice = user('alice', 1);
const bob = user('bob');
const carol = user('carol');
// Bob may use voice through a role; Carol only reads.
const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Talker', 10, 'server')").run().lastInsertRowid;
db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'use_voice', 1)").run(role);
db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(bob, role);

function channel(code, members) {
  const id = db.prepare('INSERT INTO channels (name, code) VALUES (?, ?)').run(`room-${code}`, code).lastInsertRowid;
  for (const member of members) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, member);
}

function connect(id, userId, name, isAdmin = false) {
  const handlers = {};
  const socket = {
    id, connected: true, rooms: new Set([id]),
    user: { id: userId, username: name, displayName: name, isAdmin },
    handshake: { auth: {}, headers: {}, address: '127.0.0.1' },
    on(event, handler) { (handlers[event] ||= []).push(handler); return socket; },
    emit(event, payload) { sent.push({ rooms: [id], event, payload }); return true; },
    join(rooms) { for (const room of [].concat(rooms)) socket.rooms.add(room); },
    leave(room) { socket.rooms.delete(room); },
    use() {},
    disconnect() {},
    fire(event, ...args) { for (const handler of handlers[event] || []) handler(...args); },
  };
  io.sockets.sockets.set(id, socket);
  EventEmitter.prototype.emit.call(io.sockets, 'connection', socket);
  return socket;
}

const a = connect('alice-socket', alice, 'alice', true);
const b = connect('bob-socket', bob, 'bob');
const c = connect('carol-socket', carol, 'carol');

// Alice shares her screen in the room and Bob watches it.
function aliceSharesBobWatches(code) {
  a.fire('voice-join', { code });
  b.fire('voice-join', { code });
  a.fire('screen-share-started', { code }, () => {});
  b.fire('stream-watch', { code, sharerId: alice });
  const watching = lastStreamUpdate(code);
  assert.deepEqual(watching.payload.streams[0].viewers, [{ id: bob, username: 'bob' }], 'Bob is watching');
  sent.length = 0;
}

function lastStreamUpdate(code) {
  return sent.filter(entry => entry.event === 'stream-viewers-update' && entry.payload.channelCode === code).at(-1);
}

// The update goes to the call and to everyone who can see the channel.
function assertViewerGone(code) {
  const update = lastStreamUpdate(code);
  assert.ok(update, 'clients are told');
  assert.deepEqual(update.rooms, [`voice:${code}`, `channel:${code}`]);
  assert.deepEqual(update.payload.streams, [{ sharerId: alice, sharerName: 'alice', viewers: [] }]);
  assert.equal(sent.some(entry => entry.event === 'stream-info'), false, 'nothing under the old event name');
}

test('a viewer who leaves voice is no longer shown watching', () => {
  channel('a0000001', [alice, bob, carol]);
  aliceSharesBobWatches('a0000001');
  b.fire('voice-leave', { code: 'a0000001' }, () => {});
  assertViewerGone('a0000001');
  a.fire('voice-leave', { code: 'a0000001' }, () => {});
});

test('a viewer who joins another voice room is no longer shown watching in the first', () => {
  channel('a0000002', [alice, bob]);
  channel('a0000003', [bob]);
  aliceSharesBobWatches('a0000002');
  b.fire('voice-join', { code: 'a0000003' });
  assertViewerGone('a0000002');
  b.fire('voice-leave', { code: 'a0000003' }, () => {});
  a.fire('voice-leave', { code: 'a0000002' }, () => {});
});

test('a viewer a moderator voice-kicks is no longer shown watching', () => {
  channel('a0000004', [alice, bob]);
  aliceSharesBobWatches('a0000004');
  a.fire('voice-kick', { code: 'a0000004', userId: bob });
  assertViewerGone('a0000004');
  a.fire('voice-leave', { code: 'a0000004' }, () => {});
});

test('a viewer whose connection drops is no longer shown watching once the grace period ends', (t) => {
  channel('a0000005', [alice, bob]);
  aliceSharesBobWatches('a0000005');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Bob's link died: his socket is gone, and it never comes back.
  b.connected = false;
  io.sockets.sockets.delete('bob-socket');
  b.fire('disconnect', 'transport close');
  assert.equal(lastStreamUpdate('a0000005'), undefined, 'not during the grace period');
  t.mock.timers.tick(4000);
  assertViewerGone('a0000005');
  t.mock.timers.reset();
  a.fire('voice-leave', { code: 'a0000005' }, () => {});
  // Bob is back for the tests that follow.
  b.connected = true;
  io.sockets.sockets.set('bob-socket', b);
});

test('when the last person leaves, the channel still hears that nobody is live', () => {
  channel('a0000006', [alice, carol]);
  a.fire('voice-join', { code: 'a0000006' });
  a.fire('screen-share-started', { code: 'a0000006' }, () => {});
  sent.length = 0;
  a.fire('voice-leave', { code: 'a0000006' }, () => {});
  const update = lastStreamUpdate('a0000006');
  assert.ok(update, 'sent although the room is gone');
  assert.deepEqual(update.rooms, ['voice:a0000006', 'channel:a0000006']);
  assert.deepEqual(update.payload.streams, []);
});

test('asking for voice counts says who is live in each room the member can see', () => {
  channel('a0000007', [alice, bob, carol]);
  channel('a0000008', [alice, bob]);
  aliceSharesBobWatches('a0000007');
  // Bob moves to a room Carol is not a member of, and shares there.
  b.fire('voice-join', { code: 'a0000008' });
  b.fire('screen-share-started', { code: 'a0000008' }, () => {});
  sent.length = 0;
  c.fire('get-voice-counts');
  const toCarol = sent.filter(entry => entry.rooms[0] === 'carol-socket' && entry.event === 'stream-viewers-update');
  assert.deepEqual(toCarol.map(entry => entry.payload), [
    { channelCode: 'a0000007', streams: [{ sharerId: alice, sharerName: 'alice', viewers: [] }] },
  ]);
  b.fire('voice-leave', { code: 'a0000008' }, () => {});
  a.fire('voice-leave', { code: 'a0000007' }, () => {});
});
