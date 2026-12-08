'use strict';
// Escape in a channel jumps to the newest message only when nothing on the
// handler's list of open UI is showing, it was not typed into an input that
// takes it and no soundboard hotkey is being recorded. A reply in progress
// takes it after those checks and before the jump, as in the pop-out DM window.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

// The element a key was typed into.
const target = ({ id = '', className = '', value = '' } = {}) => ({ id, value, classList: { contains: (c) => className.split(' ').includes(c) } });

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
    replyingTo: state.replying ? { id: 1 } : null,
    _recordingHotkeyFor: state.recording || null,
    _clearReply() { calls.push('reply'); this.replyingTo = null; },
    _jumpToLatest: () => calls.push('jump'),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  ui._bindAppChrome.call(app);
  delete global.localStorage;
  delete global.window;
  delete global.t;
  const press = (extra = {}) => listeners.forEach(fn => fn({ key: 'Escape', target: target(), ...extra }));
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

test('a tag popup, the preview size menu, the member search with text or the bitrate box keeps the key', async () => {
  for (const visible of ['#tag-popup', '#message-tag-editor', '.lp-size-menu']) {
    const { calls, press } = await setup({ visible });
    press();
    assert.deepEqual(calls, [], visible);
  }
  const { calls, press } = await setup();
  press({ target: target({ id: 'user-search', className: 'user-search-input', value: 'bo' }) });
  press({ target: target({ className: 'bitrate-value' }) });
  assert.deepEqual(calls, []);
  // An empty member search does nothing with Escape, so the jump still happens.
  press({ target: target({ id: 'user-search', className: 'user-search-input' }) });
  assert.deepEqual(calls, ['jump']);
});

test('a reply in progress takes Escape after open UI on the list and before the jump', async () => {
  const state = { visible: '#mention-dropdown', replying: true };
  const { calls, press } = await setup(state);
  press();
  assert.deepEqual(calls, []);
  state.visible = null;
  press();
  assert.deepEqual(calls, ['reply']);
  press();
  assert.deepEqual(calls, ['reply', 'jump']);
});

test('an Escape that is part of IME composition leaves the reply alone', async () => {
  const { calls, press } = await setup({ replying: true });
  press({ isComposing: true });
  assert.deepEqual(calls, ['jump']);
});
