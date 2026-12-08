'use strict';
// Every 30 s the page asks for the open channel's member list and voice
// roster again. A hidden tab shows neither, and coming back into view asks
// for both, so the tick does nothing while the tab is hidden. A visible tab
// keeps asking: the server rebuilds a channel's list when someone viewing it
// comes, goes or changes status, so this tick is how a quiet channel notices
// a member who comes online while looking at another channel.
//
//   node --test test/memberRefreshHidden.client.test.js
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

async function startMonitor({ hidden }) {
  const { default: ctx } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-context.js')).href);
  const emits = [];
  global.document = { hidden };
  const app = new Proxy({
    socket: { connected: true, emit: (ev) => emits.push(ev) },
    currentChannel: 'abcd1234',
    voice: null,
    pingInterval: null,
    _memberRefreshInterval: null,
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  ctx._startPingMonitor.call(app);
  return { app, emits };
}

test.beforeEach(() => { test.mock.timers.enable({ apis: ['setInterval'] }); });
test.afterEach(() => { test.mock.timers.reset(); delete global.document; });

test('a hidden tab skips the 30 s member list and voice roster refresh', async () => {
  const { emits } = await startMonitor({ hidden: true });
  test.mock.timers.tick(30000);
  assert.equal(emits.includes('request-online-users'), false);
  assert.equal(emits.includes('request-voice-users'), false);
});

test('a visible tab still refreshes both every 30 s', async () => {
  const { emits } = await startMonitor({ hidden: false });
  test.mock.timers.tick(30000);
  assert.deepEqual(emits.filter(ev => ev !== 'ping-check'), ['request-online-users', 'request-voice-users']);
});
