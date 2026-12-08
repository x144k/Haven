'use strict';

// Redrawing the channel list repaints the voice indicators from the counts
// the client already keeps (voiceCounts / voiceChannelUsers, updated by every
// voice-count-update and voice-users-update). It used to also ask the server
// for every voice count again 600 ms later, on every redraw.
//
//   node --test test/channelRenderVoiceCounts.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'app-channels.js'), 'utf8');

// Any element: every property is another such element, every call returns one.
function anyElement() {
  return new Proxy(function () {}, {
    get(target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === Symbol.iterator) return function* () {};
      if (key === 'length') return 0;
      if (!(key in target)) target[key] = anyElement();
      return target[key];
    },
    set(target, key, value) { target[key] = value; return true; },
    apply: () => anyElement(),
  });
}

function setup() {
  const timers = new Map();
  let nextTimer = 0;
  const storage = new Map();
  const context = vm.createContext({
    module: { exports: {} }, console, t: (k) => k, window: {},
    document: {
      getElementById: (id) => (id === 'dm-list' ? null : anyElement()),
      createElement: () => anyElement(),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k),
    },
    setTimeout: (fn) => { timers.set(++nextTimer, fn); return nextTimer; },
    clearTimeout: (id) => { timers.delete(id); },
  });
  vm.runInContext(SRC.replace(/^export default/m, 'module.exports ='), context);
  const emits = [];
  let indicatorRedraws = 0;
  const base = Object.assign(Object.create(context.module.exports), {
    channels: [], currentChannel: null, user: { id: 1, isAdmin: false }, serverSettings: {},
    unreadCounts: {}, voiceCounts: { abcd1234: 2 }, voiceChannelUsers: { abcd1234: [{ id: 2 }, { id: 3 }] },
    socket: { connected: true, emit: (...args) => emits.push(args) },
    _getHiddenChannels: () => [],
    _applyPersonalChannelOrder: (list) => list,
    _applyPersonalCategoryOrder: (list) => list,
    _mutedChannelList: () => [],
    _updateChannelVoiceIndicators: () => { indicatorRedraws++; },
  });
  const app = new Proxy(base, {
    get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)),
  });
  return { app, emits, timers, indicatorRedraws: () => indicatorRedraws };
}

test('a channel-list redraw repaints voice indicators without asking the server for voice counts', () => {
  const { app, emits, timers, indicatorRedraws } = setup();
  app._renderChannels();
  app._renderChannels();
  for (const [id, fn] of timers) { timers.delete(id); fn(); }
  assert.equal(indicatorRedraws(), 2, 'each redraw repaints the indicators from the counts in memory');
  assert.deepEqual(emits.filter(([event]) => event === 'get-voice-counts'), []);
});
