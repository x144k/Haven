'use strict';
// At 768px and below, where the mobile layout starts, a DM opens in full,
// not in the pop-out: on a phone the pop-out covers most of the screen, and
// it drags only with a mouse.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

async function open(innerWidth) {
  const { default: pip } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-pip-panels.js')).href);
  const panel = { style: { display: 'none' }, dataset: {}, classList: { add() {}, remove() {} } };
  global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  global.window = { innerWidth };
  global.document = { getElementById: (id) => (id === 'dm-pip-panel' ? panel : null) };
  const calls = [];
  const state = {
    currentChannel: 'general',
    channels: [{ code: 'dm1', is_dm: 1, dm_target: { id: 2, username: 'bob' } }],
    unreadCounts: {},
    socket: { emit: (event) => calls.push(event) },
    switchChannel: (code) => calls.push(`switch ${code}`),
    _closeDMPiP: () => calls.push('close'),
  };
  pip._openDMPiP.call(new Proxy(state, { get: (t, k) => (k in t ? t[k] : () => {}) }), 'dm1');
  delete global.localStorage;
  delete global.window;
  delete global.document;
  return { calls, panel, state };
}

test('at 768px and below a DM opens in full, not in the pop-out', async () => {
  for (const width of [390, 768]) {
    const { calls, panel, state } = await open(width);
    assert.deepEqual(calls, ['close', 'switch dm1'], String(width));
    assert.equal(panel.style.display, 'none');
    assert.equal(state._activeDMPip, undefined);
  }
});

test('a wider window still opens the pop-out over the channel', async () => {
  const { calls, panel, state } = await open(769);
  assert.deepEqual(calls, ['request-online-users']);
  assert.equal(panel.style.display, 'flex');
  assert.equal(state._activeDMPip, 'dm1');
});
