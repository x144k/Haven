'use strict';

// The page loads the minified Socket.IO client. Socket.IO serves the client
// itself and compresses it again on every uncached fetch, and the minified
// build is under a third the size of socket.io.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('app.html loads the minified socket.io client', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public/app.html'), 'utf8');
  const srcs = [...html.matchAll(/<script src="(\/socket\.io\/[^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(srcs, ['/socket.io/socket.io.min.js']);
});

test('the installed socket.io ships the minified client', () => {
  const dist = path.join(path.dirname(require.resolve('socket.io/package.json')), 'client-dist');
  assert.ok(fs.existsSync(path.join(dist, 'socket.io.min.js')));
});
