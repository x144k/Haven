'use strict';

// A login attempt pays a cost-12 bcrypt compare, about 200 ms, even for a
// username that does not exist. It runs on a worker thread, so a burst of
// attempts leaves the event loop free for every other socket.
//
//   node --test test/bcryptWorkers.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-bcrypt-workers-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'bcrypt-workers-test-secret';
delete process.env.HAVEN_DATABASE_URL;

const bcrypt = require('bcryptjs');
const database = require('../src/database');
const db = database.initDatabase();

// Only these process-lifetime auth cleanup timers belong to this import.
const importIntervals = [];
const nativeSetInterval = global.setInterval;
const importTimerMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  importIntervals.push(timer);
  return timer;
});
let router;
try { ({ router } = require('../src/auth')); }
finally { importTimerMock.mock.restore(); }

test.after(() => {
  for (const timer of importIntervals) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// The POST /login handler itself, past the per-address limiter.
const loginLayer = router.stack.find(l => l.route && l.route.path === '/login' && l.route.methods.post);
const loginHandler = loginLayer.route.stack.at(-1).handle;
function login(username, password) {
  return new Promise((resolve) => {
    const req = { body: { username, password, eulaVersion: '2.0', ageVerified: true }, ip: '198.51.100.7', headers: {} };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); return this; },
    };
    loginHandler(req, res);
  });
}
const INVALID = { status: 401, body: { error: 'Invalid credentials' } };

test('logins for unknown usernames do not stall the event loop while they hash', async () => {
  const burst = () => Promise.all([1, 2, 3, 4].map(i => login(`nobody${i}`, 'not-the-password')));
  // The first burst builds the dummy hash and starts the workers.
  for (const result of await burst()) assert.deepEqual(result, INVALID);

  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const results = await burst();
  delay.disable();
  for (const result of results) assert.deepEqual(result, INVALID);
  // bcryptjs on the main thread held it for about 400 ms: one 100 ms slice
  // per login, back to back.
  const maxMs = delay.max / 1e6;
  assert.ok(maxMs < 50, `the event loop stalled for ${maxMs.toFixed(0)} ms`);
});

test('hashes made on the workers still verify with bcryptjs, and the reverse', async () => {
  const workers = require('../src/bcryptWorkers');
  const made = await workers.hash('correct horse', 4);
  assert.match(made, /^\$2a\$04\$/);
  assert.equal(bcrypt.compareSync('correct horse', made), true);
  const legacy = bcrypt.hashSync('battery staple', 4);
  assert.equal(await workers.compare('battery staple', legacy), true);
  assert.equal(await workers.compare('wrong', legacy), false);
  // A hash that is not 60 characters long never matches.
  assert.equal(await workers.compare('anything', '!sso'), false);
  // Wrong argument types still reject, as bcryptjs does, so callers that
  // treat a throw as no match keep failing closed.
  await assert.rejects(workers.compare('anything', null), /Illegal arguments: string, object/);
});
