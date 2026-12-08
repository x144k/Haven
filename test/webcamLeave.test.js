'use strict';

// Leaving voice while the camera is still opening (permission prompt or a
// slow camera). Leaving found no camera to stop, so the camera stayed on
// after the call, and a later call sent it to every new peer unannounced.
// Now the camera is let go of as soon as it opens, as a join does with the
// mic (#5850), and the camera button does not report a camera error.
//
//   node --test test/webcamLeave.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const VOICE_SOURCE = fs.readFileSync(path.join(ROOT, 'public/js/voice.js'), 'utf8');
const track = (kind) => {
  const t = { kind, readyState: 'live', enabled: true, onended: null, stop: () => { t.readyState = 'ended'; }, addEventListener() {} };
  return t;
};
const stream = (tracks) => ({
  id: 'stream', getTracks: () => tracks,
  getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
  getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
});
const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1, setTargetAtTime() {} }, frequencyBinCount: 8, getByteFrequencyData() {} });
const tick = () => new Promise((r) => setTimeout(r, 10));
const made = [];
test.afterEach(() => made.splice(0).forEach((v) => v.leave()));

function setup() {
  const cameras = [];
  const emitted = [];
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
  const mediaDevices = {
    // The camera opens only when the test says so; the mic opens at once.
    getUserMedia: async (c) => {
      if (!c.video) return stream([track('audio')]);
      const cam = track('video');
      return new Promise((resolve) => cameras.push({ track: cam, open: () => resolve(stream([cam])) }));
    },
    addEventListener() {}
  };
  const store = {};
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0, mediaDevices },
    document: { getElementById: () => null },
    window: { AudioContext, addEventListener() {} },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    console: { log() {}, warn() {}, error() {} },
    AudioContext,
    MediaStream: function MediaStream(t) { return stream(t || []); },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, Promise
  });
  vm.runInContext(`${VOICE_SOURCE}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  const voice = new context.module.exports({ connected: true, on() {}, emit: (...args) => emitted.push(args[0]) });
  voice._fetchIceServers = async () => {};
  voice._ensureStunProbed = () => {};
  voice._initRNNoise = async () => {};
  voice.getRelayClientInfo = () => ({});
  made.push(voice);
  return { voice, cameras, emitted };
}

test('leaving while the camera is opening turns the camera off once it opens', async () => {
  const { voice, cameras, emitted } = setup();
  await voice.join('aaaaaaaa');
  const starting = voice.startWebcam();
  await tick();
  voice.leave();
  cameras[0].open();
  assert.equal(await starting, false);
  assert.equal(cameras[0].track.readyState, 'ended');
  assert.equal(voice.isWebcamActive, false, 'a later call does not send it to new peers');
  assert.equal(voice.webcamStream, null);
  assert.ok(!emitted.includes('webcam-started'));
});

test('a camera that opens after leaving and rejoining does not come on in the new call', async () => {
  const { voice, cameras, emitted } = setup();
  await voice.join('aaaaaaaa');
  const starting = voice.startWebcam();
  await tick();
  voice.leave();
  await voice.join('aaaaaaaa');
  cameras[0].open();
  assert.equal(await starting, false);
  assert.equal(cameras[0].track.readyState, 'ended');
  assert.equal(voice.isWebcamActive, false);
  assert.ok(!emitted.includes('webcam-started'));
});

test('a camera from the last call that opens late leaves the new call\'s camera alone', async () => {
  const { voice, cameras } = setup();
  await voice.join('aaaaaaaa');
  const first = voice.startWebcam();
  await tick();
  voice.leave();
  await voice.join('aaaaaaaa');
  const second = voice.startWebcam();
  await tick();
  cameras[1].open();
  assert.equal(await second, true);
  cameras[0].open();
  assert.equal(await first, false);
  assert.equal(cameras[0].track.readyState, 'ended');
  assert.equal(voice.isWebcamActive, true);
  assert.equal(voice.webcamStream.getVideoTracks()[0], cameras[1].track);
  voice.leave();
  assert.equal(cameras[1].track.readyState, 'ended', 'leaving still turns the new camera off');
});

test('a camera that opens while still in the call is turned on as before', async () => {
  const { voice, cameras, emitted } = setup();
  await voice.join('aaaaaaaa');
  const starting = voice.startWebcam();
  await tick();
  cameras[0].open();
  assert.equal(await starting, true);
  assert.equal(voice.isWebcamActive, true);
  assert.equal(cameras[0].track.readyState, 'live');
  assert.ok(emitted.includes('webcam-started'));
  voice.leave();
  assert.equal(cameras[0].track.readyState, 'ended');
});

function loadToggle(voice) {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-screen-webcam.js'), 'utf8');
  const btn = { textContent: '', title: '', classList: { add() {}, remove() {} } };
  const context = vm.createContext({
    module: { exports: {} }, console,
    t: (key) => key,
    document: { getElementById: (id) => (id === 'voice-cam-btn' ? btn : null) },
  });
  vm.runInContext(src.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-screen-webcam.js' });
  const toasts = [];
  const app = { voice, user: { id: 1 }, _showToast: (msg, type) => toasts.push([msg, type]), _handleWebcamStream() {}, _syncFullscreenCallControls() {} };
  return { toggle: () => context.module.exports._toggleWebcam.call(app), toasts };
}

test('the camera button reports no camera error when the call was left while it opened', async () => {
  const voice = { inVoice: true, isWebcamActive: false, _voiceSessionGeneration: 1, startWebcam: async () => { voice.inVoice = false; return false; } };
  const { toggle, toasts } = loadToggle(voice);
  await toggle();
  assert.deepEqual(toasts, []);
});

test('the camera button reports no camera error when the call was left and rejoined while it opened', async () => {
  const voice = { inVoice: true, isWebcamActive: false, _voiceSessionGeneration: 1, startWebcam: async () => { voice._voiceSessionGeneration = 2; return false; } };
  const { toggle, toasts } = loadToggle(voice);
  await toggle();
  assert.deepEqual(toasts, []);
});

test('the camera button still reports a camera that fails while in the call', async () => {
  const voice = { inVoice: true, isWebcamActive: false, _voiceSessionGeneration: 1, startWebcam: async () => false };
  const { toggle, toasts } = loadToggle(voice);
  await toggle();
  assert.deepEqual(toasts, [['voice.camera_error', 'error']]);
});
