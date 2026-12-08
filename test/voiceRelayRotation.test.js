'use strict';

/**
 * A channel's code can change in the middle of a relayed call (dynamic codes,
 * or a member removed from a private channel). The call must carry on under
 * the new code: on the server the relay keeps the call's kind, its router and
 * everyone's tracks, so the safety net in src/socketHandlers/index.js finds
 * each session's person still in the call, and still closes a session that a
 * join left under the old code; in the app the relay session asks with the
 * new code and, when it is lost before or after the change, starts again
 * under it. mediasoup is faked here, so this runs without it installed and
 * without opening any port.
 *
 *   node --test test/voiceRelayRotation.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-relay-rotation-'));

let nextId = 0;
const id = (prefix) => `${prefix}-${++nextId}`;
// A test sets this to hold the next router until it lets it go.
let holdRouter = null;
const addon = require('../src/voiceRelay/addon');
addon.loadMediasoup = () => ({
  async createWorker() {
    return {
      on() {},
      close() {},
      async createWebRtcServer() { return {}; },
      async createRouter() {
        if (holdRouter) await holdRouter();
        return {
          rtpCapabilities: {},
          close() {},
          async createWebRtcTransport({ appData }) {
            return {
              id: id('t'), appData, iceParameters: {}, iceCandidates: [], dtlsParameters: {},
              async setMaxIncomingBitrate() {},
              close() {},
              async produce({ kind, appData }) {
                return { id: id('p'), kind, appData, paused: false, closed: false, close() { this.closed = true; } };
              },
            };
          },
        };
      },
    };
  },
});
const { createVoiceRelay } = require('../src/voiceRelay');
const registerVoiceRelay = require('../src/socketHandlers/voiceRelay');
const { rotateLiveChannelState } = require('../src/channelRotation');

const OLD = 'aaaaaaaa';
const NEW = 'bbbbbbbb';

test.after(() => fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }));

function relayedCall(userIds) {
  const settings = { voice_relay_mode: 'builtin', voice_relay_address: '203.0.113.5' };
  const voiceRelay = createVoiceRelay({ getSetting: (key) => settings[key] ?? null, onRoomLost() {} });
  const state = {
    channelUsers: new Map(),
    voiceUsers: new Map([[OLD, new Map(userIds.map(userId => [userId, { socketId: `s${userId}` }]))]]),
    activeMusic: new Map(),
    musicQueues: new Map(),
    activeScreenSharers: new Map(),
    activeScreenSessions: new Map(),
    activeWebcamUsers: new Map(),
    activeWebcamStreamIds: new Map(),
    streamViewers: new Map(),
    pendingVoiceLeave: new Map(),
    pendingTempDelete: new Map(),
    voiceRelay,
  };
  const ask = (userId) => {
    const handlers = new Map();
    registerVoiceRelay({
      id: `s${userId}`,
      user: { id: userId },
      on: (event, fn) => handlers.set(event, fn),
      to: () => ({ emit() {} }),
    }, { io: {}, state });
    return (event, data) => new Promise((resolve) => handlers.get(event)(data, resolve));
  };
  const rotate = () => rotateLiveChannelState({
    sockets: { adapter: { rooms: new Map() }, sockets: new Map() },
    to: () => ({ to: () => ({ emit() {} }) }),
  }, state, 9, OLD, NEW);
  return { voiceRelay, state, ask, rotate };
}

// The safety net from src/socketHandlers/index.js (dropRelayUser and the
// interval that calls it), run against this state. Returns one pass of it.
function loadSafetyNet(state) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'socketHandlers', 'index.js'), 'utf8');
  const start = source.indexOf('  function dropRelayUser(');
  const end = source.indexOf('  const dmCalls = createDmCalls(');
  assert.ok(start > 0 && end > start, 'the safety net moved in src/socketHandlers/index.js');
  let pass = null;
  new Function('state', 'io', 'voiceUsers', 'setInterval', source.slice(start, end))(
    state, { to: () => ({ emit() {} }) }, state.voiceUsers, (fn) => { pass = fn; return {}; });
  return pass;
}

test('a relayed call keeps its relay sessions and tracks across a channel code change', async () => {
  const { voiceRelay, state, ask, rotate } = relayedCall([7, 8]);
  const alice = ask(7);
  const bob = ask(8);

  assert.equal(voiceRelay.kindFor(OLD, false), 'relay');
  const joined = await alice('relay:join', { code: OLD });
  assert.ok(joined.ok, joined.error);
  assert.ok((await bob('relay:join', { code: OLD })).ok);
  const mic = await alice('relay:produce', { code: OLD, transportId: joined.send.id, kind: 'audio', rtpParameters: {}, source: 'mic' });
  assert.ok(mic.ok, mic.error);

  rotate();

  assert.equal(voiceRelay.currentKind(NEW), 'relay');
  assert.equal(voiceRelay.currentKind(OLD), null);
  assert.deepEqual(voiceRelay.sessions(), [{ code: NEW, userId: 7 }, { code: NEW, userId: 8 }]);
  loadSafetyNet(state)();
  assert.deepEqual(voiceRelay.sessions(), [{ code: NEW, userId: 7 }, { code: NEW, userId: 8 }]);
  const producers = await bob('relay:producers', { code: NEW });
  assert.ok(producers.ok, producers.error);
  assert.deepEqual(producers.producers.map(p => p.producerId), [mic.producerId]);
  assert.equal(voiceRelay.status().calls, 1);
});

test('a relay join still setting up when the code changes does not leave a session behind', async () => {
  const { voiceRelay, state, ask, rotate } = relayedCall([7]);
  const alice = ask(7);
  let routerAsked, letRouterGo;
  const asked = new Promise((resolve) => { routerAsked = resolve; });
  holdRouter = () => {
    holdRouter = null;
    routerAsked();
    return new Promise((resolve) => { letRouterGo = resolve; });
  };

  assert.equal(voiceRelay.kindFor(OLD, false), 'relay');
  const joining = alice('relay:join', { code: OLD });
  await asked;
  // The code changes while the call's first router is being made: the join
  // finishes under the old code, after the relay moved the call.
  rotate();
  letRouterGo();
  assert.ok((await joining).ok);
  assert.deepEqual(voiceRelay.sessions(), [{ code: OLD, userId: 7 }]);

  loadSafetyNet(state)();
  assert.deepEqual(voiceRelay.sessions(), []);
  assert.equal(voiceRelay.status().calls, 0);
  assert.equal(voiceRelay.currentKind(NEW), 'relay');
});

function loadVoiceManager(globals) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'voice.js'), 'utf8');
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0 },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, length: 0, key: () => null },
    console: { log() {}, warn() {}, error() {} },
    Date,
    ...globals,
  });
  vm.runInContext(`${source}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  return context.module.exports;
}

function loadMigrateChannelCodeState() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'app-socket.js'), 'utf8');
  const context = vm.createContext({
    module: { exports: {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {}, length: 0, key: () => null },
    document: { getElementById: () => null },
  });
  vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-socket.js' });
  return context.module.exports._migrateChannelCodeState;
}

// A VoiceManager in a relayed call on OLD, with relay sessions and timers faked.
function relayedVoice() {
  const sessions = [];
  class FakeRelaySession {
    constructor(socket, code, opts) {
      this.code = code;
      this.opts = opts;
      this.closed = false;
      sessions.push(this);
    }
    start() { return new Promise((resolve) => { this.finishStart = resolve; }); }
    isLive() { return !this.closed; }
    close() { this.closed = true; }
  }
  const timers = [];
  const VoiceManager = loadVoiceManager({
    window: { HavenRelaySession: FakeRelaySession },
    setTimeout: (fn) => timers.push(fn),
    clearTimeout() {},
  });
  const migrateChannelCodeState = loadMigrateChannelCodeState();
  const voice = Object.create(VoiceManager.prototype);
  Object.assign(voice, {
    socket: {},
    rtcConfig: { iceServers: [] },
    inVoice: true,
    currentChannel: OLD,
    _callTransport: 'relay',
    _voiceSessionGeneration: 1,
  });
  const published = { count: 0 };
  voice._publishRelayTracks = async () => { published.count++; };
  return { voice, sessions, timers, published, migrate: () => migrateChannelCodeState.call({ voice }, OLD, NEW) };
}

test('the app\'s relay session follows a channel code change and restarts under the new code', async () => {
  const { voice, sessions, timers, published, migrate } = relayedVoice();

  const starting = voice._ensureRelay(OLD);
  // The code changes while the session is still starting.
  migrate();
  assert.equal(voice.currentChannel, NEW);
  assert.equal(sessions[0].code, NEW);
  sessions[0].finishStart();
  await starting;
  assert.equal(sessions[0].closed, false);
  assert.equal(published.count, 1);

  // Later the session is lost (the relay restarted, say).
  sessions[0].opts.onLost('relay restarted');
  assert.equal(timers.length, 1);
  timers[0]();
  assert.equal(sessions[0].closed, true);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1].code, NEW);
});

test('a relay restart already waiting when the code changes starts under the new code', async () => {
  const { voice, sessions, timers, migrate } = relayedVoice();

  const starting = voice._ensureRelay(OLD);
  sessions[0].finishStart();
  await starting;
  // The session is lost, and the code changes before the restart is due.
  sessions[0].opts.onLost('connection failed');
  assert.equal(timers.length, 1);
  migrate();
  timers[0]();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[1].code, NEW);
});
