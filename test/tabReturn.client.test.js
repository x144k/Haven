'use strict';

// Coming back to a hidden tab used to fetch the open channel again and
// redraw it, and after 30 s hidden it also dropped and reopened the
// socket. A connected socket keeps receiving while the tab is hidden, so
// the return now checks that the socket still answers and asks only for
// the member list and voice roster, which the 30 s refresh skips while
// the tab is hidden.
//
//   node --test test/tabReturn.client.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

let clock = 1_000_000;
class FakeDate extends Date { static now() { return clock; } }

const timers = [];
const docListeners = {};
const winListeners = {};
const sandbox = {
  console: { log() {}, warn() {}, error() {} },
  setTimeout(fn, ms) { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
  clearTimeout(t) { if (t) t.cleared = true; },
  setInterval() { return {}; },
  clearInterval() {},
  requestAnimationFrame() {},
  Date: FakeDate,
  t: (key) => key,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: {
    hidden: false,
    addEventListener(ev, fn) { (docListeners[ev] ||= []).push(fn); },
    getElementById: () => ({ textContent: '', style: {}, classList: { add() {}, remove() {} } }),
  },
  window: {
    addEventListener(ev, fn) { (winListeners[ev] ||= []).push(fn); },
    location: { reload() {} },
  },
};

const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/app-socket.js'), 'utf8');
const context = vm.createContext({ module: { exports: {} }, ...sandbox });
vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-socket.js' });
const methods = context.module.exports;

function setup({ voice = null } = {}) {
  timers.length = 0;
  for (const k of Object.keys(docListeners)) delete docListeners[k];
  for (const k of Object.keys(winListeners)) delete winListeners[k];
  const socket = {
    connected: true,
    emits: [],
    disconnects: 0,
    connects: 0,
    on() {},
    once() {},
    off() {},
    emit(ev, data) { this.emits.push({ ev, data }); },
    disconnect() { this.disconnects += 1; },
    connect() { this.connects += 1; },
  };
  const app = Object.assign({
    socket,
    voice,
    currentChannel: 'abcd1234',
    _coupledToBottom: true,
    _setupFerrySocket() {},
    _scrollToBottom() {},
    _lightVoiceResync() {},
    _pingSend() { this.socket.emit('ping-check'); },
  }, methods);
  methods._listenSession.call(app);
  return { app, socket };
}

const fire = (listeners, ev) => { for (const fn of listeners[ev] || []) fn(); };
function hideFor(ms) {
  context.document.hidden = true;
  fire(docListeners, 'visibilitychange');
  clock += ms;
  context.document.hidden = false;
  fire(docListeners, 'visibilitychange');
}
const sent = (socket) => socket.emits.map(e => e.ev).filter(ev => ev !== 'visibility-change');

test('a tab shown again after 45 s hidden keeps its socket and probes it', () => {
  const { socket } = setup();
  hideFor(45000);
  assert.equal(socket.disconnects, 0, 'the socket is not dropped');
  assert.equal(socket.connects, 0, 'nor reopened');
  assert.deepEqual(sent(socket), ['ping-check', 'request-online-users', 'request-voice-users']);
});

test('the return asks once for the member list and voice roster the hidden tab skipped', () => {
  const { socket } = setup();
  hideFor(5000);
  const asked = socket.emits.filter(e => e.ev.startsWith('request-')).map(e => [e.ev, { ...e.data }]);
  assert.deepEqual(asked, [
    ['request-online-users', { code: 'abcd1234' }],
    ['request-voice-users', { code: 'abcd1234', iAmInVoice: false }],
  ]);
});

test('a return just after a reconnect leaves both lists to the connect handler', () => {
  const { app, socket } = setup();
  app._lastConnectTime = clock + 44000;
  hideFor(45000);
  assert.deepEqual(sent(socket), ['ping-check']);
});

test('a short tab switch does not fetch the channel or the channel list again', () => {
  const { socket } = setup();
  hideFor(5000);
  for (const ev of ['enter-channel', 'get-messages', 'get-channel-members', 'get-channels']) {
    assert.equal(sent(socket).includes(ev), false, `${ev} is not sent`);
  }
});

test('a socket that does not answer the probe is resynced', () => {
  const { socket } = setup();
  hideFor(45000);
  for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  assert.equal(socket.disconnects, 1);
  assert.equal(socket.connects, 1);
});

test('the focus that comes with the return does not send a second probe', () => {
  const { socket } = setup();
  hideFor(45000);
  fire(winListeners, 'focus');
  assert.equal(sent(socket).filter(ev => ev === 'ping-check').length, 1);
});

test('a live call still rebinds its voice slot on return', () => {
  const voice = { inVoice: true, currentChannel: 'abcd1234', localStream: {}, getRelayClientInfo: () => ({}) };
  const { socket } = setup({ voice });
  hideFor(45000);
  assert.equal(socket.disconnects, 0);
  assert.equal(sent(socket).includes('voice-rejoin'), true);
});
