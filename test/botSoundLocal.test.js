'use strict';

// A bot's soundboard call (POST /api/webhooks/:token/sounds) reaches every
// member viewing the bot's channel. Each one who was in a call mixed the clip
// into their own mic, so the call heard it once per viewer, and the bot
// needed no voice permission to do it. The bot's sound now plays on each
// device only; a member's own soundboard click still goes into the call.
//
//   node --test test/botSoundLocal.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const load = (name, globals) => {
  const context = vm.createContext({ module: { exports: {} }, exports: {}, console, t: k => k, ...globals });
  const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules', name), 'utf8');
  vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: name });
  return context.module.exports;
};

const setup = () => {
  const played = [];
  class Audio {
    constructor(url) { this.url = url; }
    play() { played.push(`local ${this.url}`); return Promise.resolve(); }
  }
  const handlers = {};
  const app = {
    ...load('app-socket-events.js', { document: {} }),
    ...load('app-sounds.js', { Audio, localStorage: { getItem: () => null } }),
    currentChannel: 'textchan',
    channels: [],
    customSounds: [],
    notifications: { volume: 1 },
    socket: { on: (ev, h) => { handlers[ev] = h; }, emit() {} },
    voice: {
      inVoice: true,
      currentChannel: 'voicechan',
      playSoundToVC: (url) => { played.push(`call ${url}`); return true; },
    },
  };
  app._listenMessageChanges();
  return { app, handlers, played };
};

test('a bot sound plays on this device only, even while in a call', () => {
  const { handlers, played } = setup();
  handlers['play-sound']({ channelCode: 'textchan', soundUrl: '/sounds/ding.mp3', botName: 'Bot' });
  assert.deepEqual(played, ['local /sounds/ding.mp3']);
});

test('a bot sound for a channel this member is not viewing does not play', () => {
  const { handlers, played } = setup();
  handlers['play-sound']({ channelCode: 'other', soundUrl: '/sounds/ding.mp3' });
  assert.deepEqual(played, []);
});

test('a member clicking a soundboard sound still sends it into the call', () => {
  const { app, played } = setup();
  app._playSoundFile('/sounds/ding.mp3');
  assert.deepEqual(played, ['call /sounds/ding.mp3']);
});
