'use strict';

/**
 * A second relay:produce for a source this person already sends (the answer
 * to the first was lost, so their app tried again) replaces the first track.
 * The rest of the call must hear that the first one stopped. Otherwise they
 * keep it, and the next track check drops it together with the audio of the
 * new one, leaving this person silent (#5908). mediasoup is faked here, so
 * this runs without it installed and without opening any port.
 *
 *   node --test test/voiceRelayReplace.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-relay-replace-'));

let nextId = 0;
const id = (prefix) => `${prefix}-${++nextId}`;
const addon = require('../src/voiceRelay/addon');
addon.loadMediasoup = () => ({
  async createWorker() {
    return {
      on() {},
      close() {},
      async createWebRtcServer() { return {}; },
      async createRouter() {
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

test.after(() => fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }));

test('a second mic from the same person announces that the first one stopped', async () => {
  const settings = { voice_relay_mode: 'builtin', voice_relay_address: '203.0.113.5' };
  const voiceRelay = createVoiceRelay({ getSetting: (key) => settings[key] ?? null, onRoomLost() {} });
  const code = 'abcd1234';
  assert.equal(voiceRelay.kindFor(code, false), 'relay');

  const handlers = new Map();
  const sent = [];
  const socket = {
    id: 's1',
    user: { id: 7 },
    on: (event, fn) => handlers.set(event, fn),
    to: (room) => ({ emit: (event, data) => sent.push({ room, event, data }) }),
  };
  registerVoiceRelay(socket, {
    io: {},
    state: {
      voiceUsers: new Map([[code, new Map([[7, { socketId: 's1' }]])]]),
      activeScreenSharers: new Map(),
      activeWebcamUsers: new Map(),
      voiceRelay,
    },
  });
  const ask = (event, data) => new Promise((resolve) => handlers.get(event)({ code, ...data }, resolve));

  const joined = await ask('relay:join', {});
  assert.ok(joined.ok, joined.error);
  const mic = { transportId: joined.send.id, kind: 'audio', rtpParameters: {}, source: 'mic' };
  const first = await ask('relay:produce', mic);
  const second = await ask('relay:produce', mic);
  assert.ok(first.ok && second.ok);

  assert.deepEqual(sent.map(s => [s.room, s.event, s.data.producerId]), [
    [`voice:${code}`, 'relay:new-producer', first.producerId],
    [`voice:${code}`, 'relay:producer-closed', first.producerId],
    [`voice:${code}`, 'relay:new-producer', second.producerId],
  ]);
  assert.deepEqual(sent[1].data, { channelCode: code, producerId: first.producerId, userId: 7, source: 'mic' });
  assert.deepEqual(voiceRelay.producers(code, 'u8').map(p => p.producerId), [second.producerId]);
});
