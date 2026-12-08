'use strict';
// Escape in a channel jumps to the newest message only when nothing on the
// handler's list of open UI is showing and no soundboard hotkey is being
// recorded.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

async function setup(state = {}) {
  const { default: ui } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-ui.js')).href);
  const el = (on) => ({ style: {}, classList: { toggle() {}, contains: () => false }, addEventListener() {}, getClientRects: () => (on ? [1] : []) });
  const els = {};
  const listeners = [];
  global.localStorage = { getItem: () => null };
  global.window = {};
  global.t = (k) => k;
  global.document = {
    getElementById: (id) => (els[id] ||= el(false)),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.split(', ').includes(state.visible) ? [el(true)] : []),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture === true) listeners.push(fn); },
  };
  const calls = [];
  const app = new Proxy({
    currentChannel: 'general',
    _recordingHotkeyFor: state.recording || null,
    _jumpToLatest: () => calls.push('jump'),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  ui._bindAppChrome.call(app);
  delete global.localStorage;
  delete global.window;
  delete global.t;
  const press = () => listeners.forEach(fn => fn({ key: 'Escape' }));
  return { calls, press };
}

test('Escape jumps to the newest message when nothing else has the key', async () => {
  const { calls, press } = await setup();
  press();
  assert.deepEqual(calls, ['jump']);
});

test('a reaction picker, the quick emoji editor, a voice recording or a hotkey being recorded keeps the key', async () => {
  for (const visible of ['.reaction-picker', '.reaction-full-picker', '.quick-emoji-editor', '#voice-record-bar']) {
    const { calls, press } = await setup({ visible });
    press();
    assert.deepEqual(calls, [], visible);
  }
  const { calls, press } = await setup({ recording: 'airhorn' });
  press();
  assert.deepEqual(calls, []);
});
