'use strict';

/**
 * The server the socket test harness boots hashes passwords at bcrypt's
 * lowest cost. At the server's own cost of 12, every account a test
 * registered took about a fifth of a second to hash.
 *
 *   node --test test/socketServerHarness.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const http = require('node:http');

test('the harness server hashes passwords at the lowest bcrypt cost', async () => {
  // Catch the server's launch instead of running it, and answer the
  // harness's health check, so no port is needed.
  const realSpawn = childProcess.spawn;
  const realGet = http.get;
  const prev = process.env.NODE_OPTIONS;
  let launched;
  childProcess.spawn = (cmd, args, opts) => { launched = opts; return { exitCode: 0 }; };
  http.get = (url, cb) => { process.nextTick(cb, { statusCode: 200 }); return { on() {} }; };
  process.env.NODE_OPTIONS = '--no-deprecation';
  try {
    const { createHarness } = require('./socketServerHarness');
    const h = createHarness(0, 'bcrypt-cost');
    await h.start();
    await h.stop();
  } finally {
    childProcess.spawn = realSpawn;
    http.get = realGet;
    if (prev === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prev;
  }

  const hash = childProcess.execFileSync(process.execPath,
    ['-e', "process.stdout.write(require('bcryptjs').hashSync('access12345', 12))"],
    { cwd: launched.cwd, env: launched.env, encoding: 'utf8' });
  assert.match(hash, /^\$2a\$04\$/, 'a cost 12 hash is made at cost 4');
  assert.match(launched.env.NODE_OPTIONS, /^--no-deprecation /, 'options a test set are kept');
});
