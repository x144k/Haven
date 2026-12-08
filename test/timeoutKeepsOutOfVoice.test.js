'use strict';

// A timeout keeps its member out of the server's voice rooms as well as its
// text. Joining, rejoining after a reconnect and the server's own heal are
// refused while it lasts, with the timeout notice, and the app is told to
// leave the call it counted itself in. Giving a timeout ends the member's
// call: from a moderator, from AutoMod, and from the moderation API and bots
// through the same helper. A DM call goes on, as DMs do (#5640), and once
// the timeout is over they can join again. In the app, a refused join takes
// the voice bar down as soon as the refusal arrives.
//
// No port is opened: the real socket layer runs against fake sockets.
//
//   node --test test/timeoutKeepsOutOfVoice.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-timeout-voice-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'timeout-voice-secret';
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
const runtime = require('../src/socketHandlers').setupSocketHandlers(io, db, { isIpBanned: () => false });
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
// Bob and Carol may use voice through a role.
const role = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Talker', 10, 'server')").run().lastInsertRowid;
db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'use_voice', 1)").run(role);
for (const id of [bob, carol]) db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(id, role);

function channel(code, members, isDm = 0) {
  const id = db.prepare('INSERT INTO channels (name, code, is_dm) VALUES (?, ?, ?)').run(`room-${code}`, code, isDm).lastInsertRowid;
  for (const member of members) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, member);
}
const ROOM = 'b0000001';
const DM = 'b00000d1';
channel(ROOM, [alice, bob, carol]);
channel(DM, [bob, carol], 1);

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

const inCall = (code, id) => !!runtime.state.voiceUsers.get(code)?.has(id);
const toBob = (event) => sent.filter(entry => entry.rooms[0] === 'bob-socket' && entry.event === event).map(entry => entry.payload);
const timeOut = (minutes) => db.prepare("INSERT INTO mutes (user_id, muted_by, reason, expires_at) VALUES (?, ?, 'test', datetime('now', ?))").run(bob, alice, `+${minutes} minutes`);
const NOTICE = /^You are in a timeout for \d+ more minutes?$/;

test.afterEach(() => {
  db.prepare('DELETE FROM mutes').run();
  for (const s of [a, b, c]) for (const code of [ROOM, DM]) if (inCall(code, s.user.id)) s.fire('voice-leave', { code }, () => {});
  sent.length = 0;
});

test('a timed-out member is refused at voice-join, told why and told to leave the call', () => {
  timeOut(30);
  b.fire('voice-join', { code: ROOM });
  assert.equal(inCall(ROOM, bob), false, 'not in the call');
  assert.deepEqual(toBob('error-msg'), ['You are in a timeout for 30 more minutes']);
  assert.deepEqual(toBob('voice-channel-gone'), [{ code: ROOM }]);
  assert.deepEqual(toBob('voice-existing-users'), []);
});

test('a rejoin after a reconnect and the server\'s heal are refused the same way', () => {
  timeOut(30);
  b.fire('voice-rejoin', { code: ROOM });
  assert.equal(inCall(ROOM, bob), false, 'the rejoin did not put him back');
  b.fire('request-voice-users', { code: ROOM, iAmInVoice: true });
  assert.equal(inCall(ROOM, bob), false, 'the heal did not put him back');
  assert.equal(toBob('error-msg').length, 2);
  for (const msg of toBob('error-msg')) assert.match(msg, NOTICE);
  assert.deepEqual(toBob('voice-channel-gone'), [{ code: ROOM }, { code: ROOM }]);
});

test('a DM call stays open during a timeout', () => {
  timeOut(30);
  b.fire('voice-join', { code: DM });
  assert.equal(inCall(DM, bob), true);
  assert.deepEqual(toBob('error-msg'), []);
});

test('once the timeout is over they can join again', () => {
  db.prepare("INSERT INTO mutes (user_id, muted_by, reason, expires_at) VALUES (?, ?, 'old', datetime('now', '-1 minutes'))").run(bob, alice);
  b.fire('voice-join', { code: ROOM });
  assert.equal(inCall(ROOM, bob), true, 'an expired timeout keeps nobody out');
  b.fire('voice-leave', { code: ROOM }, () => {});
  timeOut(30);
  a.fire('unmute-user', { userId: bob });
  b.fire('voice-join', { code: ROOM });
  assert.equal(inCall(ROOM, bob), true, 'a lifted timeout keeps nobody out');
});

test('a moderator\'s timeout ends the member\'s call in the server\'s rooms', () => {
  b.fire('voice-join', { code: ROOM });
  c.fire('voice-join', { code: ROOM });
  assert.equal(inCall(ROOM, bob), true);
  sent.length = 0;
  a.fire('mute-user', { userId: bob, duration: 15, reason: 'shouting' });
  assert.equal(inCall(ROOM, bob), false, 'out of the call');
  assert.equal(inCall(ROOM, carol), true, 'nobody else is touched');
  assert.deepEqual(toBob('voice-kicked'), [{ channelCode: ROOM, reason: 'You are in a timeout for 15 more minutes' }]);
  assert.ok(sent.some(entry => entry.rooms[0] === 'carol-socket' && entry.event === 'voice-user-left' && entry.payload.user.id === bob),
    'the others in the call are told he left');
  assert.equal(b.rooms.has(`voice:${ROOM}`), false);
});

test('a moderator\'s timeout leaves a DM call alone', () => {
  b.fire('voice-join', { code: DM });
  sent.length = 0;
  a.fire('mute-user', { userId: bob, duration: 15 });
  assert.equal(inCall(DM, bob), true);
  assert.deepEqual(toBob('voice-kicked'), []);
});

test('an AutoMod timeout ends the member\'s call too', () => {
  const set = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  set.run('automod_enabled', 'true');
  set.run('automod_words', JSON.stringify([{ name: 'rude', words: ['bananarama'], strikes: 3 }]));
  require('../src/automod').invalidate();
  try {
    b.fire('voice-join', { code: ROOM });
    assert.equal(inCall(ROOM, bob), true);
    sent.length = 0;
    b.fire('send-message', { code: ROOM, content: 'bananarama' });
    assert.equal(toBob('muted').length, 1, 'AutoMod gave the timeout');
    assert.equal(inCall(ROOM, bob), false, 'and ended his call');
    assert.equal(toBob('voice-kicked').length, 1);
    assert.match(toBob('voice-kicked')[0].reason, NOTICE);
  } finally {
    db.prepare("DELETE FROM server_settings WHERE key IN ('automod_enabled', 'automod_words')").run();
    db.prepare('DELETE FROM automod_infractions').run();
    require('../src/automod').invalidate();
  }
});

test('the moderation API and bots end the call through the same helper', () => {
  b.fire('voice-join', { code: ROOM });
  sent.length = 0;
  // What both HTTP routes write: an expiry in SQLite's own time format.
  const expiresAt = new Date(Date.now() + 20 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  db.prepare('INSERT INTO mutes (user_id, muted_by, reason, expires_at) VALUES (?, ?, ?, ?)').run(bob, alice, '', expiresAt);
  runtime.liveAccess.dropTimedOut(bob);
  assert.equal(inCall(ROOM, bob), false);
  assert.deepEqual(toBob('voice-kicked'), [{ channelCode: ROOM, reason: 'You are in a timeout for 20 more minutes' }]);

  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  for (const route of ["'/api/moderation/mute'", "'/api/webhooks/:token/moderation/mute'"]) {
    const start = src.indexOf(`app.post(${route}`);
    assert.ok(start > 0, route);
    const body = src.slice(start, src.indexOf('\napp.', start + 1));
    assert.ok(body.indexOf('socketRuntime?.liveAccess?.dropTimedOut(userId)') > body.indexOf('INSERT INTO mutes'), `${route} ends the call once the mute is written`);
  }
});

test('without an active timeout the helper ends no call', () => {
  b.fire('voice-join', { code: ROOM });
  sent.length = 0;
  runtime.liveAccess.dropTimedOut(bob);
  assert.equal(inCall(ROOM, bob), true);
  assert.deepEqual(toBob('voice-kicked'), []);
});

test('the notice above the message box and the moderator\'s Timeout dialog say voice is covered too', () => {
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/locales/en.json'), 'utf8'));
  for (const key of ['timeout_notice_one', 'timeout_notice_other']) assert.match(en.toasts[key], /voice/);
  assert.match(en.modals.admin_action.desc_mute, /join voice channels/);
  assert.match(en.modals.admin_action.desc_mute, /removed from any voice channel/);
});

// The app side of a refused join: it painted itself into the call as it
// asked, and voice-channel-gone takes the voice bar down at once.
function voiceManager() {
  const handlers = {};
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console: { log() {}, warn() {}, error: console.error },
    setTimeout, clearTimeout, Date,
  });
  vm.runInContext(`${fs.readFileSync(path.join(__dirname, '../public/js/voice.js'), 'utf8')}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  const voice = Object.create(context.module.exports.prototype);
  const order = [];
  voice.socket = { on: (event, handler) => { handlers[event] = handler; } };
  voice.inVoice = true;
  voice.currentChannel = ROOM;
  voice.leave = () => { order.push('leave'); voice.inVoice = false; voice.currentChannel = null; };
  voice.onChannelGone = () => order.push('ui');
  voice._setupSocketListeners();
  return { voice, order, gone: handlers['voice-channel-gone'] };
}

test('the app leaves and clears its voice bar when told the channel is gone', () => {
  const { order, gone } = voiceManager();
  gone({ code: ROOM });
  assert.deepEqual(order, ['leave', 'ui']);
});

test('after a reconnect the voice bar clears once the gone channel is confirmed, and stays when it came back', () => {
  const confirmed = voiceManager();
  confirmed.voice.deferChannelGone(6000);
  confirmed.gone({ code: ROOM });
  assert.deepEqual(confirmed.order, [], 'nothing yet while the channel list is on its way');
  confirmed.voice.resolveDeferredChannelGone(null);
  assert.deepEqual(confirmed.order, ['leave', 'ui']);

  const recovered = voiceManager();
  recovered.voice.deferChannelGone(6000);
  recovered.gone({ code: ROOM });
  recovered.voice.resolveDeferredChannelGone(ROOM);
  assert.deepEqual(recovered.order, []);
});

test('the app\'s channel-gone hook takes down the voice buttons, status and bar', () => {
  // Every element and global the voice controls bind to is a stand-in.
  const anything = new Proxy(function () {}, {
    get: (target, key) => (key === Symbol.toPrimitive ? () => '' : key === 'then' ? undefined : anything),
    apply: () => anything, construct: () => anything, set: () => true,
  });
  const context = vm.createContext({
    module: { exports: {} }, document: anything, window: anything, localStorage: anything, navigator: anything,
    t: (key) => key, setTimeout, clearTimeout, setInterval: () => 0,
    requestAnimationFrame: () => 0, cancelAnimationFrame() {}, console,
  });
  const source = fs.readFileSync(path.join(__dirname, '../public/js/modules/app-voice-controls.js'), 'utf8');
  vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-voice-controls.js' });
  const calls = [];
  const voice = {};
  const app = new Proxy({ voice }, {
    get: (own, key) => (key in own ? own[key]
      : typeof key === 'string' && key.startsWith('_') ? (...args) => { calls.push([key, ...args]); return anything; }
        : anything),
  });
  context.module.exports._bindVoiceControls.call(app);
  assert.equal(typeof voice.onChannelGone, 'function');
  calls.length = 0;
  voice.onChannelGone();
  assert.deepEqual(calls, [['_updateVoiceButtons', false], ['_updateVoiceBar']]);
});
