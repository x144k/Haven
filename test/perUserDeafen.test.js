'use strict';

// Deafening one person in a call (they stop hearing you) holds through a
// microphone switch, a reopened headset and a rebuilt connection, and
// undeafen gives them the microphone that is on now.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const VOICE_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/voice.js'), 'utf8');
const track = (kind) => {
  const listeners = [];
  const t = { kind, readyState: 'live', enabled: true, stop: () => { t.readyState = 'ended'; }, addEventListener: (e, f) => { if (e === 'ended') listeners.push(f); }, lose: () => { t.readyState = 'ended'; listeners.forEach((f) => f()); } };
  return t;
};
const stream = (tracks) => ({ getTracks: () => tracks, getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'), getVideoTracks: () => [] });
const node = () => ({ connect() {}, disconnect() {}, start() {}, gain: { value: 1, setTargetAtTime() {} }, frequencyBinCount: 8, getByteFrequencyData() {} });
class RTCPeerConnection {
  constructor() { this.senders = []; this.connectionState = 'new'; }
  addTrack(t) { const s = { track: t, replaceTrack: (n) => { s.track = n; return Promise.resolve(); } }; this.senders.push(s); return s; }
  getSenders() { return this.senders; }
  addEventListener() {}
  close() {}
}
const made = [];
test.afterEach(() => made.splice(0).forEach((v) => v.leave()));
function setup() {
  const raws = [];
  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = node(); }
    addEventListener() {}
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return node(); }
    createAnalyser() { return node(); }
    createGain() { return node(); }
    createOscillator() { return node(); }
    createMediaStreamDestination() { return Object.assign(node(), { stream: stream([track('audio')]) }); }
  }
  const mediaDevices = {
    getUserMedia: async () => { const t = track('audio'); raws.push(t); return stream([t]); },
    addEventListener() {}
  };
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0, mediaDevices },
    document: { getElementById: () => null },
    window: { AudioContext, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    console: { log() {}, warn() {}, error() {} },
    AudioContext, RTCPeerConnection,
    MediaStream: function MediaStream(t) { return stream(t || []); },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, Promise
  });
  vm.runInContext(`${VOICE_SOURCE}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  const voice = new context.module.exports({ connected: true, on() {}, emit() {} });
  voice._fetchIceServers = async () => {};
  voice._ensureStunProbed = () => {};
  voice._initRNNoise = async () => {};
  voice.getRelayClientInfo = () => ({});
  made.push(voice);
  return { voice, raws };
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const sent = (voice, userId) => voice.peers.get(userId).connection.getSenders()[0].track;
const mic = (voice) => voice.localStream.getAudioTracks()[0];

test('a deafened person still hears nothing after the microphone is reopened, and undeafen sends the new one', async () => {
  const { voice, raws } = setup();
  await voice.join('aaaaaaaa');
  await voice._createPeer(7, 'bob', false);
  voice.deafenUser(7);
  const silent = sent(voice, 7);
  assert.notEqual(silent, mic(voice));
  raws[0].lose();
  await tick();
  assert.equal(raws.length, 2, 'the headset was opened again');
  assert.equal(sent(voice, 7), silent, 'they still get the silent track');
  voice.undeafenUser(7);
  assert.equal(sent(voice, 7), mic(voice));
  assert.equal(sent(voice, 7).readyState, 'live');
});

test('a manual microphone switch leaves a deafened person deafened and others on the new mic', async () => {
  const { voice } = setup();
  await voice.join('aaaaaaaa');
  await voice._createPeer(7, 'bob', false);
  await voice._createPeer(8, 'eve', false);
  voice.deafenUser(7);
  const silent = sent(voice, 7);
  await voice.switchInputDevice('other');
  assert.equal(sent(voice, 7), silent);
  assert.equal(sent(voice, 8), mic(voice));
  voice.undeafenUser(7);
  assert.equal(sent(voice, 7), mic(voice));
});

test('a deafened person who reconnects stays deafened on the new connection', async () => {
  const { voice } = setup();
  await voice.join('aaaaaaaa');
  await voice._createPeer(7, 'bob', false);
  voice.deafenUser(7);
  await voice._createPeer(7, 'bob', false);
  assert.equal(voice.isUserDeafened(7), true);
  assert.notEqual(sent(voice, 7), mic(voice));
  voice.undeafenUser(7);
  assert.equal(sent(voice, 7), mic(voice));
});
