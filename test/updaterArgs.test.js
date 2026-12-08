'use strict';

// Update Now (src/routes/maintenance.js) starts scripts/update.js. Under
// systemd or pm2 Haven waits for the updater, so an updater also told to
// wait for Haven's pid gave up after a minute and left the install as it
// was, on every stable-channel update. Without either, an early access
// update did not wait for Haven to exit.
//
//   node --test test/updaterArgs.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-updater-args-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'j'.repeat(64);

const { updaterArgs } = require('../src/routes/maintenance');

// maintenance.js loads src/auth.js, whose timers keep the process running,
// so end it once done.
test.after(() => {
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5 });
  setImmediate(() => process.exit(0));
});

const script = path.join('/haven', 'scripts', 'update.js');
const args = (supervised, early) => updaterArgs('/haven', 'git', { port: 3000, supervised, early, pid: 4242 });

test('under systemd or pm2 the updater neither waits for Haven nor starts it', () => {
  assert.deepEqual(args(true, false), [script, 'git', '--port', '3000', '--no-restart']);
  assert.deepEqual(args(true, true), [script, 'git', '--port', '3000', '--no-restart', '--early']);
});

test('otherwise the updater waits for Haven to exit, on either channel', () => {
  assert.deepEqual(args(false, false), [script, 'git', '--port', '3000', '--wait-pid', '4242']);
  assert.deepEqual(args(false, true), [script, 'git', '--port', '3000', '--wait-pid', '4242', '--early']);
});
