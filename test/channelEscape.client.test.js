'use strict';
// Escape in a channel jumps to the newest message only when nothing on the
// handler's list of open UI is showing, it was not typed into an input that
// takes it and no soundboard hotkey is being recorded. A reply in progress
// takes it after those checks and before the jump, as in the pop-out DM window,
// and then the bar offering a jump back to unread messages.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

// The element a key was typed into.
const target = ({ id = '', className = '', value = '' } = {}) => ({ id, value, classList: { contains: (c) => className.split(' ').includes(c) } });

async function setup(state = {}) {
  const { default: ui } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-ui.js')).href);
  const el = (on) => ({ style: {}, value: '', classList: { toggle() {}, contains: () => false }, addEventListener() {}, getClientRects: () => (on ? [1] : []) });
  // thread: a thread docked beside the channel, which Escape closes.
  const els = state.thread ? { 'thread-panel': el(true) } : {};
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
    _hideUnreadBar() {
      if (!state.unreadBar) return false;
      state.unreadBar = false;
      calls.push('unread bar');
      return true;
    },
    _jumpToLatest: () => calls.push('jump'),
    _closeThread: () => calls.push('thread'),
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

test('the bar offering a jump back to unread takes Escape after a reply and before the jump', async () => {
  const state = { replying: true, unreadBar: true };
  const { calls, press } = await setup(state);
  press();
  assert.deepEqual(calls, ['reply']);
  press();
  assert.deepEqual(calls, ['reply', 'unread bar']);
  press();
  assert.deepEqual(calls, ['reply', 'unread bar', 'jump']);
  // An Escape that is part of IME composition leaves the bar alone too.
  const composing = await setup({ unreadBar: true });
  composing.press({ isComposing: true });
  assert.deepEqual(composing.calls, ['jump']);
});

// The docked thread's own Escape rule closed it under all of these, so one
// press closed one of them and the thread.
test('with a thread docked, what keeps the key from the jump keeps the thread open too', async () => {
  let r = await setup({ thread: true });
  r.press();
  assert.ok(r.calls.includes('thread'));
  for (const visible of ['.reaction-picker', '.reaction-full-picker', '.quick-emoji-editor', '#voice-record-bar', '#tag-popup', '#message-tag-editor', '.lp-size-menu']) {
    r = await setup({ visible, thread: true });
    r.press();
    assert.deepEqual(r.calls, [], visible);
  }
  for (const typedInto of [{ id: 'user-search', value: 'ali' }, { className: 'bitrate-value' }]) {
    r = await setup({ thread: true });
    r.press({ target: target(typedInto) });
    assert.deepEqual(r.calls, [], JSON.stringify(typedInto));
  }
  r = await setup({ thread: true, recording: 'airhorn' });
  r.press();
  assert.deepEqual(r.calls, []);
});
