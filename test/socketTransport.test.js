'use strict';

// The app connects over WebSocket first and falls back to long-polling, rather
// than starting every load with polling round trips before the upgrade.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('the socket tries WebSocket first and keeps polling as the fallback', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'public/js/app.js'), 'utf8');
  const options = app.slice(app.indexOf('this.socket = io({'), app.indexOf('});', app.indexOf('this.socket = io({')));
  assert.match(options, /transports: \['websocket', 'polling'\]/);
  assert.match(options, /tryAllTransports: true/);
});

test('the bundled socket.io client knows tryAllTransports', () => {
  const [major, minor] = require('socket.io-client/package.json').version.split('.').map(Number);
  assert.ok(major > 4 || (major === 4 && minor >= 8), 'socket.io-client 4.8 or later');
});
