'use strict';

/**
 * A call that starts on the voice relay while the relay cannot start (its
 * port is taken, say) must move to direct connections, as it does when the
 * admin turns the relay off. Otherwise the call stays relayed, those whose
 * app uses the relay keep retrying relay:join, and they cannot hear each
 * other. A relay worker that dies during a join is not a failed start: the
 * next join starts the relay again, so that call stays relayed. mediasoup is
 * faked here, so this runs without it installed and without opening any port.
 *
 *   node --test test/voiceRelayFallback.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-relay-fallback-'));

// The first test's relay cannot take its port; the second one's can.
let portTaken = true;
const addon = require('../src/voiceRelay/addon');
addon.loadMediasoup = () => ({
  async createWorker() {
    let died = () => {};
    return {
      on(event, fn) { if (event === 'died') died = fn; },
      close() {},
      async createWebRtcServer() {
        if (portTaken) throw new Error('listen EADDRINUSE: address already in use 0.0.0.0:40000');
        return {};
      },
      // The worker process exits while a router is being made: its died
      // handler runs and the request is rejected.
      async createRouter() {
        died(new Error('Worker exited'));
        throw new Error('Channel closed');
      },
    };
  },
});
const { createVoiceRelay } = require('../src/voiceRelay');

test.after(() => fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }));

test('a call whose relay cannot start moves to direct connections, announced once', async () => {
  const settings = { voice_relay_mode: 'builtin', voice_relay_address: '203.0.113.5' };
  const ended = [];
  const relay = createVoiceRelay({
    getSetting: (key) => settings[key] ?? null,
    onRoomLost() {},
    onRelayEnded: (code) => ended.push(code),
  });
  await relay.boot();
  assert.equal(relay.status().state, 'error');

  // A new call still tries the relay, so it starts again once the port is free.
  const code = 'abcd1234';
  assert.equal(relay.kindFor(code, false), 'relay');

  // Two people join at once and both relay:join calls fail.
  const joins = await Promise.allSettled([relay.join(code, 'u1', 1), relay.join(code, 'u2', 2)]);
  assert.deepEqual(joins.map(j => j.status), ['rejected', 'rejected']);
  assert.match(joins[0].reason.message, /Port 40000 is already in use/);

  assert.equal(relay.currentKind(code), 'direct');
  assert.equal(relay.kindFor(code, true), 'direct');
  assert.deepEqual(ended, [code]);
});

test('a call whose relay worker dies during a join stays relayed', async () => {
  portTaken = false;
  const settings = { voice_relay_mode: 'builtin', voice_relay_address: '203.0.113.5' };
  const ended = [];
  const relay = createVoiceRelay({
    getSetting: (key) => settings[key] ?? null,
    onRoomLost() {},
    onRelayEnded: (code) => ended.push(code),
  });
  await relay.boot();
  assert.equal(relay.status().state, 'running');

  const code = 'abcd5678';
  assert.equal(relay.kindFor(code, false), 'relay');

  // The only worker dies while the join waits for its router, which leaves
  // the relay in the error state as well.
  await assert.rejects(relay.join(code, 'u1', 1), /Channel closed/);
  assert.equal(relay.status().state, 'error');

  assert.equal(relay.currentKind(code), 'relay');
  assert.deepEqual(ended, []);
});
