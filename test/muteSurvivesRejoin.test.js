'use strict';

// After a reload, a reconnect or a phone coming back to the foreground,
// Haven rejoins voice by itself. join() kept mute and deafen only from the
// in-memory flags, which start off on a fresh page and after a soft leave,
// so the rejoin opened the mic and the sound again. Mute and deafen are now
// kept in localStorage for the voice session and cleared by leave().
//
//   node --test test/muteSurvivesRejoin.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ROOT = path.join(__dirname, '..');
const VOICE_SOURCE = fs.readFileSync(path.join(ROOT, 'public/js/voice.js'), 'utf8');

const track = (kind) => ({ kind, readyState: 'live', enabled: true, stop() { this.readyState = 'ended'; }, addEventListener() {} });
const stream = (tracks) => ({ getTracks: () => tracks, getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'), getVideoTracks: () => [] });
const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1, setTargetAtTime() {} }, frequencyBinCount: 8, getByteFrequencyData() {} });
const made = [];
test.afterEach(() => made.splice(0).forEach((v) => { if (v.inVoice) v.leave(); }));

// One page: a VoiceManager over the given storage. A second call with the
// same storage is the page after a reload.
function page(store, { desktop } = {}) {
  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = node(); }
    addEventListener() {}
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return node(); }
    createAnalyser() { return node(); }
    createGain() { return node(); }
    createMediaStreamDestination() { return Object.assign(node(), { stream: stream([track('audio')]) }); }
  }
  const mediaDevices = { getUserMedia: async () => stream([track('audio')]), addEventListener() {} };
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0, mediaDevices },
    document: { getElementById: () => null, querySelectorAll: () => [] },
    window: { AudioContext, addEventListener() {} },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    console: { log() {}, warn() {}, error() {} },
    AudioContext,
    MediaStream: function MediaStream(t) { return stream(t || []); },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, Promise,
    ...(desktop ? { havenDesktop: desktop } : {}),
  });
  vm.runInContext(`${VOICE_SOURCE}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  const emits = [];
  const voice = new context.module.exports({ connected: true, on() {}, emit: (ev, data) => emits.push([ev, data]) });
  voice._fetchIceServers = async () => {};
  voice._ensureStunProbed = () => {};
  voice._initRNNoise = async () => {};
  voice.getRelayClientInfo = () => ({});
  made.push(voice);
  return { voice, emits };
}
const micOn = (voice) => voice.rawStream.getAudioTracks()[0].enabled;

test('a muted member is still muted when the page reloads and rejoins', async () => {
  const store = {};
  const before = page(store).voice;
  await before.join('aaaaaaaa');
  before.toggleMute();
  assert.equal(store.haven_voice_muted, '1');

  const { voice, emits } = page(store);
  await voice.join(store.haven_voice_channel);
  assert.equal(voice.isMuted, true);
  assert.equal(micOn(voice), false, 'the mic track stays off');
  const events = emits.map(([ev]) => ev);
  assert.ok(events.indexOf('voice-mute-state') > events.indexOf('voice-join'), 'the server hears about the mute after the join');
  assert.deepEqual({ ...emits.find(([ev]) => ev === 'voice-mute-state')[1] }, { code: 'aaaaaaaa', muted: true });
});

test('a deafened member is still deafened after a reload, and the server is told', async () => {
  const store = {};
  const before = page(store).voice;
  await before.join('aaaaaaaa');
  before.toggleMute();
  before.toggleDeafen();
  assert.equal(store.haven_voice_deafened, '1');

  const { voice, emits } = page(store);
  await voice.join('aaaaaaaa');
  assert.equal(voice.isDeafened, true);
  assert.equal(voice.isMuted, true);
  const events = emits.map(([ev]) => ev);
  assert.ok(events.indexOf('voice-deafen-state') > events.indexOf('voice-join'));
  assert.deepEqual({ ...emits.find(([ev]) => ev === 'voice-deafen-state')[1] }, { code: 'aaaaaaaa', deafened: true });
});

test('the rejoin after a soft leave (a dropped connection) keeps mute and deafen', async () => {
  const store = {};
  const { voice } = page(store);
  await voice.join('aaaaaaaa');
  voice.toggleMute();
  voice.toggleDeafen();
  voice._softLeave();
  assert.equal(voice.isMuted, false, 'a soft leave resets the flags');
  assert.equal(store.haven_voice_muted, '1', 'but keeps what was remembered');
  await voice.join('aaaaaaaa');
  assert.equal(voice.isMuted, true);
  assert.equal(voice.isDeafened, true);
  assert.equal(micOn(voice), false);
});

test('unmuting and undeafening are remembered too', async () => {
  const store = {};
  const before = page(store).voice;
  await before.join('aaaaaaaa');
  before.toggleMute();
  before.toggleDeafen();
  before.toggleDeafen();
  before.toggleMute();
  assert.equal('haven_voice_muted' in store, false);
  assert.equal('haven_voice_deafened' in store, false);

  const { voice, emits } = page(store);
  await voice.join('aaaaaaaa');
  assert.equal(voice.isMuted, false);
  assert.equal(voice.isDeafened, false);
  assert.equal(micOn(voice), true);
  assert.equal(emits.some(([ev]) => ev === 'voice-mute-state' || ev === 'voice-deafen-state'), false);
});

test('a deliberate leave forgets mute and deafen, so the next join starts unmuted as before', async () => {
  const store = {};
  const { voice } = page(store);
  await voice.join('aaaaaaaa');
  voice.toggleMute();
  voice.toggleDeafen();
  voice.leave();
  assert.equal('haven_voice_muted' in store, false);
  assert.equal('haven_voice_deafened' in store, false);
  await voice.join('bbbbbbbb');
  assert.equal(voice.isMuted, false);
  assert.equal(voice.isDeafened, false);

  const reloaded = page(store).voice;
  await reloaded.join('aaaaaaaa');
  assert.equal(reloaded.isMuted, false);
});

test('moving to another room keeps mute and deafen remembered for a later reload', async () => {
  const store = {};
  const { voice } = page(store);
  await voice.join('aaaaaaaa');
  voice.toggleMute();
  voice.toggleDeafen();
  await voice.join('bbbbbbbb');
  assert.equal(voice.isMuted, true);
  assert.equal(store.haven_voice_muted, '1', 'the leave inside the move does not lose it');
  assert.equal(store.haven_voice_deafened, '1');

  const reloaded = page(store).voice;
  await reloaded.join(store.haven_voice_channel);
  assert.equal(reloaded.isMuted, true);
  assert.equal(reloaded.isDeafened, true);
});

test('a mute toggled outside voice is not kept past the page', () => {
  const store = {};
  const { voice } = page(store);
  voice.toggleMute();
  voice.toggleDeafen();
  assert.deepEqual(Object.keys(store), []);
});

test('with a Desktop push to talk key bound, a rejoin still starts muted after an unmuted reload', async () => {
  const store = {};
  const desktop = { shortcuts: { getConfig: async () => ({ ptt: 'F13' }) } };
  const before = page(store, { desktop }).voice;
  await before.join('aaaaaaaa');
  assert.equal(before.isMuted, true);
  before.toggleMute();
  assert.equal('haven_voice_muted' in store, false, 'the key was down when the page went away');

  const { voice } = page(store, { desktop });
  await voice.join('aaaaaaaa');
  assert.equal(voice.isMuted, true);
  assert.equal(micOn(voice), false);
});

// The three automatic rejoins in app-socket.js put the mute and deafen
// buttons in step with the restored state.
function app({ voice, store }) {
  const handlers = {};
  const docListeners = {};
  const timers = [];
  const calls = [];
  const globals = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
    clearTimeout() {},
    setInterval: () => ({}),
    clearInterval() {},
    requestAnimationFrame() {},
    Date,
    t: (k) => k,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    document: {
      hidden: false,
      addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn); },
      getElementById: () => ({ textContent: '', style: {}, classList: { add() {}, remove() {} } }),
    },
    window: { addEventListener() {}, location: { reload() {} } },
  };
  const context = vm.createContext({ module: { exports: {} }, ...globals });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/modules/app-socket.js'), 'utf8').replace(/^export default/m, 'module.exports ='), context, { filename: 'app-socket.js' });
  const methods = context.module.exports;
  const state = {
    socket: { connected: true, on: (ev, fn) => { handlers[ev] = fn; }, once() {}, off() {}, emit() {}, connect() {} },
    voice,
    currentChannel: null,
    user: {},
    _voiceDisconnectTimer: null,
    _savedVoiceRejoinTimer: null,
    _channelsWatchdog: null,
    _prefsReceived: true,
    _pendingStatus: null,
    _lastConnectTime: 0,
    _coupledToBottom: false,
    _wakeCheckInterval: null,
  };
  const self = new Proxy(state, {
    get: (target, key) => (key in target ? target[key] : (typeof key === 'string' && key.startsWith('_') ? (...args) => { calls.push(key); } : undefined)),
  });
  methods._listenSession.call(self);
  return { handlers, docListeners, timers, calls };
}
const voiceStub = () => ({
  inVoice: false,
  isMuted: false,
  _softLeftChannel: null,
  deferChannelGone() {},
  liveVoicePeerCount: () => 0,
  getRelayClientInfo: () => ({}),
  async join(code) { this.inVoice = true; this.currentChannel = code; this.isMuted = true; return true; },
});
const settle = () => new Promise((r) => setImmediate(r));
const synced = (calls) => calls.indexOf('_syncMuteDeafenButtons') > calls.indexOf('_updateVoiceButtons') && calls.includes('_updateVoiceButtons');

test('the rejoin after a soft leave updates the mute and deafen buttons', async () => {
  const voice = voiceStub();
  voice._softLeftChannel = 'abcd1234';
  const { handlers, calls } = app({ voice, store: {} });
  handlers.connect();
  await settle();
  assert.equal(voice.inVoice, true);
  assert.ok(synced(calls), `buttons not synced: ${calls.join(', ')}`);
});

test('the rejoin of the saved channel after a reload updates the mute and deafen buttons', async () => {
  const voice = voiceStub();
  const { handlers, timers, calls } = app({ voice, store: { haven_voice_channel: 'abcd1234' } });
  handlers.connect();
  const rejoin = timers.find((t) => t.ms === 1500);
  assert.ok(rejoin, 'the saved channel rejoin is scheduled');
  await rejoin.fn();
  assert.equal(voice.inVoice, true);
  assert.ok(synced(calls), `buttons not synced: ${calls.join(', ')}`);
});

test('the rejoin when a phone comes back to the foreground updates the mute and deafen buttons', async () => {
  const voice = voiceStub();
  const { docListeners, timers, calls } = app({ voice, store: { haven_voice_channel: 'abcd1234' } });
  for (const fn of docListeners.visibilitychange || []) fn();
  const rejoin = timers.find((t) => t.ms === 500);
  assert.ok(rejoin, 'the foreground rejoin is scheduled');
  await rejoin.fn();
  assert.equal(voice.inVoice, true);
  assert.ok(synced(calls), `buttons not synced: ${calls.join(', ')}`);
});
