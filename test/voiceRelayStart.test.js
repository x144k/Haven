'use strict';

/**
 * A voice relay that cannot take its port (EADDRINUSE) must close the worker
 * process it started. People in a relayed call keep retrying relay:join
 * (every 15 seconds after the first few tries), and each retry starts the
 * relay again, so a worker left open on every failed start piles up
 * processes. mediasoup is faked here, so this runs without it installed and
 * without opening any port.
 *
 *   node --test test/voiceRelayStart.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-relay-start-'));

const workers = [];
const addon = require('../src/voiceRelay/addon');
addon.loadMediasoup = () => ({
  async createWorker() {
    const worker = {
      closed: false,
      on() {},
      close() { this.closed = true; },
      async createWebRtcServer() { throw new Error('listen EADDRINUSE: address already in use 0.0.0.0:40000'); },
    };
    workers.push(worker);
    return worker;
  },
});
const { MediasoupRelay } = require('../src/voiceRelay/mediasoup');

test.after(() => fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }));

test('a relay whose port is taken closes the worker it started, on every retry', async () => {
  const relay = new MediasoupRelay({ settings: () => ({ port: 40000, workers: 1, address: '203.0.113.5' }) });
  for (let i = 0; i < 3; i++) {
    assert.equal(await relay.start(), false);
    assert.equal(relay.state, 'error');
    assert.match(relay.error, /Port 40000 is already in use/);
  }
  assert.equal(workers.length, 3);
  assert.deepEqual(workers.map(w => w.closed), [true, true, true]);
  assert.deepEqual(relay.status().ports, []);
});
