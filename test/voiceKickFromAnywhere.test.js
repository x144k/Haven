'use strict';

// A moderator's Voice Kick works from outside the call. It used to take
// being in the same voice room: from anywhere else the voice panel and the
// sidebar offered the button, but outside every call the app sent nothing,
// and from another call it named the moderator's own room, where the target
// was not. The server also ignored a kicker who was not in the named room.
// Now the app names the room the list shows, and the server takes it from
// anyone who can see that room's roster, with the same permission and rank
// checks as before.
//
// The server half runs the real socket layer against fake sockets, so no
// port is opened.
//
//   node --test test/voiceKickFromAnywhere.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-voice-kick-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'voice-kick-secret';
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
function role(name, level, permissions, members) {
  const id = db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, ?, 'server')").run(name, level).lastInsertRowid;
  for (const permission of permissions) db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(id, permission);
  for (const member of members) db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(member, id);
}
const alice = user('alice', 1);
const mona = user('mona');
const bob = user('bob');
const carol = user('carol');
const nina = user('nina');
// Mona and Nina moderate; Bob and Carol talk.
role('Moderator', 50, ['kick_user', 'use_voice'], [mona, nina]);
role('Talker', 10, ['use_voice'], [bob, carol]);

function channel(code, members, isDm = 0) {
  const id = db.prepare('INSERT INTO channels (name, code, is_dm) VALUES (?, ?, ?)').run(`room-${code}`, code, isDm).lastInsertRowid;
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
const m = connect('mona-socket', mona, 'mona');
const b = connect('bob-socket', bob, 'bob');
const c = connect('carol-socket', carol, 'carol');
const n = connect('nina-socket', nina, 'nina');

const to = (socketId, event) => sent.filter(entry => entry.rooms[0] === socketId && entry.event === event).map(entry => entry.payload);
const lastRoster = (code) => sent.filter(entry => entry.event === 'voice-users-update' && entry.payload.channelCode === code).at(-1)?.payload.users.map(u => u.username);

test('a moderator who is in no call disconnects a member from voice', () => {
  channel('b0000001', [mona, bob, carol]);
  b.fire('voice-join', { code: 'b0000001' });
  c.fire('voice-join', { code: 'b0000001' });
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000001', userId: bob });
  assert.deepEqual(to('bob-socket', 'voice-kicked'), [{ channelCode: 'b0000001', kickedBy: 'mona' }]);
  assert.deepEqual(lastRoster('b0000001'), ['carol'], 'the room and its channel see him gone');
  assert.deepEqual(to('mona-socket', 'error-msg'), ['Kicked bob from voice']);
  c.fire('voice-leave', { code: 'b0000001' }, () => {});
});

test('a moderator in one call disconnects a member from another', () => {
  channel('b0000002', [mona]);
  channel('b0000003', [mona, bob]);
  m.fire('voice-join', { code: 'b0000002' });
  b.fire('voice-join', { code: 'b0000003' });
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000003', userId: bob });
  assert.deepEqual(to('bob-socket', 'voice-kicked'), [{ channelCode: 'b0000003', kickedBy: 'mona' }]);
  assert.deepEqual(lastRoster('b0000003'), []);
  m.fire('voice-leave', { code: 'b0000002' }, () => {});
});

test('kicking the last person out empties the room, and a temporary one goes', () => {
  channel('b0000004', [mona, bob, carol]);
  db.prepare('UPDATE channels SET is_temp_voice = 1 WHERE code = ?').run('b0000004');
  b.fire('voice-join', { code: 'b0000004' });
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000004', userId: bob });
  assert.equal(to('bob-socket', 'voice-kicked').length, 1);
  const count = sent.filter(entry => entry.event === 'voice-count-update' && entry.payload.code === 'b0000004').at(-1);
  assert.deepEqual(count.rooms, ['channel:b0000004']);
  assert.equal(count.payload.count, 0);
  assert.equal(db.prepare('SELECT 1 FROM channels WHERE code = ?').get('b0000004'), undefined, 'an emptied temporary room goes, as after a leave');
  const audit = db.prepare("SELECT details FROM audit_log WHERE action = 'voice_kick' ORDER BY id DESC").get();
  assert.deepEqual(JSON.parse(audit.details), { channel: 'room-b0000004' }, 'the log still names the room it went with');
});

test('a member without the kick permission is refused, from outside the call too', () => {
  channel('b0000005', [bob, carol]);
  b.fire('voice-join', { code: 'b0000005' });
  sent.length = 0;
  c.fire('voice-kick', { code: 'b0000005', userId: bob });
  assert.deepEqual(to('carol-socket', 'error-msg'), ['You don\'t have permission to kick users from voice']);
  assert.deepEqual(to('bob-socket', 'voice-kicked'), []);
  b.fire('voice-leave', { code: 'b0000005' }, () => {});
});

test('a moderator cannot disconnect someone of equal or higher rank', () => {
  channel('b0000006', [alice, mona, nina]);
  a.fire('voice-join', { code: 'b0000006' });
  n.fire('voice-join', { code: 'b0000006' });
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000006', userId: alice });
  assert.deepEqual(to('mona-socket', 'error-msg'), ['You can\'t kick a user with equal or higher rank']);
  assert.deepEqual(to('alice-socket', 'voice-kicked'), [], 'an admin outranks her');
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000006', userId: nina });
  assert.deepEqual(to('mona-socket', 'error-msg'), ['You can\'t kick a user with equal or higher rank']);
  assert.deepEqual(to('nina-socket', 'voice-kicked'), [], 'a fellow moderator is her equal');
  a.fire('voice-leave', { code: 'b0000006' }, () => {});
  n.fire('voice-leave', { code: 'b0000006' }, () => {});
});

test('a room whose roster the moderator cannot see is out of reach, such as a DM call', () => {
  channel('b0000007', [alice, bob], 1);
  b.fire('voice-join', { code: 'b0000007' });
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000007', userId: bob });
  assert.deepEqual(to('bob-socket', 'voice-kicked'), []);
  assert.deepEqual(to('mona-socket', 'error-msg'), [], 'and nothing says who is in it');
  b.fire('voice-leave', { code: 'b0000007' }, () => {});
});

test('someone who has already left gets a notice instead of silence', () => {
  channel('b0000008', [mona, bob]);
  sent.length = 0;
  m.fire('voice-kick', { code: 'b0000008', userId: bob });
  assert.deepEqual(to('mona-socket', 'error-msg'), ['User is not in voice']);
});

// ── The app ──────────────────────────────────────────

// The voice user menu, loaded the way the app merges it, with a fake page.
function menuApp(voice) {
  const emitted = [];
  let menu = null;
  const document = {
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {}, removeEventListener() {},
    body: { appendChild() {} },
    createElement: () => {
      let buttons = null;
      menu = {
        style: {},
        getBoundingClientRect: () => ({}),
        querySelector: () => ({ addEventListener() {} }),
        querySelectorAll: (sel) => (sel !== '.voice-user-menu-action' ? [] : (buttons ??= [...menu.innerHTML.matchAll(/data-action="([^"]+)"/g)].map(([, action]) => {
          const button = { dataset: { action }, addEventListener(type, fn) { button.click = () => fn({ stopPropagation() {} }); } };
          return button;
        }))),
      };
      return menu;
    },
  };
  const context = vm.createContext({
    module: { exports: {} }, console, t: (key) => key, document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { innerWidth: 1000, innerHeight: 800 },
    requestAnimationFrame() {}, setTimeout() {}, clearTimeout() {},
  });
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'app-users.js'), 'utf8');
  vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-users.js' });
  // State the app sets up elsewhere, so the stub below leaves it alone.
  const base = {
    ...context.module.exports,
    // As plain values: the app builds them in its own realm.
    socket: { emit: (...args) => emitted.push(JSON.parse(JSON.stringify(args))) }, user: { id: 1 },
    voice: { screenSharers: new Set(), isUserDeafened: () => false, ...voice },
    _streamInfoByChannel: {}, _escapeHtml: (s) => String(s),
    _hasPerm: (perm) => perm === 'kick_user',
  };
  const app = new Proxy(base, {
    get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)),
  });
  const anchor = { getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0 }) };
  const kick = (code) => {
    app._showVoiceUserMenu(anchor, 6, 'bob', code);
    menu.querySelectorAll('.voice-user-menu-action').find(button => button.dataset.action === 'voice-kick').click();
  };
  return { kick, emitted };
}

test('Voice Kick from the list of a room you are not in names that room', () => {
  const { kick, emitted } = menuApp({ inVoice: false, currentChannel: null });
  kick('gaming');
  assert.deepEqual(emitted, [['voice-kick', { code: 'gaming', userId: 6 }]]);
});

test('Voice Kick while in another call names the listed room, not yours', () => {
  const { kick, emitted } = menuApp({ inVoice: true, currentChannel: 'chill' });
  kick('gaming');
  assert.deepEqual(emitted, [['voice-kick', { code: 'gaming', userId: 6 }]]);
});

test('Voice Kick in your own call names it, as before', () => {
  const { kick, emitted } = menuApp({ inVoice: true, currentChannel: 'gaming' });
  kick('gaming');
  assert.deepEqual(emitted, [['voice-kick', { code: 'gaming', userId: 6 }]]);
});
