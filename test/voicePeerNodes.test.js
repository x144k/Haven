'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
// _playAudio wires each person as source → analyser and source → gain →
// speakers. Removing that person has to unhook both, or the graph keeps the
// old set (and its ended stream) until you leave the call.
function rig() {
  global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const els = new Map();
  const container = { appendChild: (el) => els.set(el.id, el) };
  global.document = {
    getElementById: (id) => id === 'audio-container' ? container : els.get(id) || null,
    createElement: () => ({ volume: 1, dataset: {}, remove() { els.delete(this.id); } }),
  };
  delete require.cache[require.resolve('../public/js/voice.js')];
  const { VoiceManager } = require('../public/js/voice.js');
  const made = {};
  const node = (kind) => () => {
    const n = {
      disconnected: false, gain: { value: 1 }, frequencyBinCount: 4,
      connect() {}, disconnect() { n.disconnected = true; }, getByteFrequencyData() {},
    };
    made[kind] = n;
    return n;
  };
  const voice = Object.assign(Object.create(VoiceManager.prototype), {
    peers: new Map(), gainNodes: new Map(), screenGainNodes: new Map(), analysers: new Map(),
    talkingState: new Map(), _screenDelivered: new Set(), isDeafened: false, onTalkingChange: null,
    audioCtx: { createMediaStreamSource: node('source'), createAnalyser: node('analyser'), createGain: node('gain') },
    _ensureAudioCtx() {}, _voiceOut: () => ({}),
  });
  return { voice, made };
}
test.afterEach(() => { delete global.localStorage; delete global.document; });
test('a peer who leaves or reconnects has their audio nodes unhooked', () => {
  const { voice, made } = rig();
  voice.peers.set(7, { connection: { close() {} } });
  voice._playAudio(7, {});
  voice._removePeer(7);
  assert.equal(made.source.disconnected, true);
  assert.equal(made.gain.disconnected, true);
  assert.equal(voice.analysers.has(7), false);
});
test('a relayed voice that ends has its audio nodes unhooked', () => {
  const { voice, made } = rig();
  voice._playAudio(7, {});
  voice._clearRemoteVoice(7);
  assert.equal(made.source.disconnected, true);
  assert.equal(made.gain.disconnected, true);
});
