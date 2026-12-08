'use strict';
// Escape closes the DM window, but never at the cost of something the
// person was doing: a picker, a reply, a half typed message, or a thread
// they are typing in each take the key first.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

async function setup(state = {}) {
  const { default: pip } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-pip-panels.js')).href);
  const shown = (on) => ({ getClientRects: () => (on ? [1] : []), contains: (el) => el === 'in-thread', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], classList: { contains: () => false, add() {}, remove() {} }, style: {} });
  const els = {
    'dm-pip-panel': shown(state.open !== false),
    'thread-panel': shown(!!state.thread),
    'dm-pip-input': { value: state.draft || '', addEventListener() {} },
  };
  const listeners = [];
  global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  global.window = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
  global.document = {
    activeElement: state.focus || null,
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => (sel.includes('.edit-textarea') ? (state.editing ? {} : null) : (state.picker ? {} : null)),
    querySelectorAll: () => (state.inFront ? [shown(true)] : []),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture === true) listeners.push(fn); },
  };
  const calls = [];
  const app = new Proxy({
    _dmPipReplyingTo: state.replying ? { id: 1 } : null,
    _closeDMPiP: () => calls.push('close'),
    _clearDMPiPReply: () => calls.push('reply'),
    _closeReactionPickers: () => calls.push('pickers'),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  pip._bindThreadAndDmPanels.call(app);
  delete global.localStorage;
  delete global.window;
  const press = (extra = {}) => {
    let stopped = false;
    const e = { key: 'Escape', stopImmediatePropagation: () => { stopped = true; }, ...extra };
    listeners.forEach(fn => fn(e));
    return stopped;
  };
  return { calls, press };
}

test('Escape closes an open DM window and keeps the key from anything behind it', async () => {
  const { calls, press } = await setup();
  assert.equal(press(), true);
  assert.deepEqual(calls, ['close']);
});

test('Escape leaves the DM window alone when it is not open, with a modifier, or while editing', async () => {
  for (const [state, extra] of [[{ open: false }, {}], [{}, { shiftKey: true }], [{ editing: true }, {}]]) {
    const { calls, press } = await setup(state);
    assert.equal(press(extra), false);
    assert.deepEqual(calls, []);
  }
});

test('a picker, a reply, a draft, something in front or a thread being typed in takes the key first', async () => {
  let r = await setup({ picker: true, replying: true });
  assert.equal(r.press(), true);
  assert.deepEqual(r.calls, ['pickers']);
  r = await setup({ replying: true });
  assert.equal(r.press(), true);
  assert.deepEqual(r.calls, ['reply']);
  r = await setup({ draft: 'half a thought' });
  assert.equal(r.press(), false);
  assert.deepEqual(r.calls, []);
  r = await setup({ inFront: true });
  assert.equal(r.press(), false);
  assert.deepEqual(r.calls, []);
  r = await setup({ thread: true, focus: 'in-thread' });
  assert.equal(r.press(), false);
  assert.deepEqual(r.calls, []);
});

// The page as _setupUI wires it, with a thread docked beside the open DM
// window: the thread's own Escape rule (app-ui.js) is bound too, and the
// listeners run in the order they were added.
async function setupPage(state = {}) {
  const { default: ui } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-ui.js')).href);
  const { default: pip } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-pip-panels.js')).href);
  const el = (on) => ({ on, style: {}, dataset: {}, value: '', classList: { toggle() {}, contains: () => false, add() {}, remove() {} }, addEventListener() {}, closest: () => null, querySelector: () => null, querySelectorAll: () => [], getClientRects() { return this.on ? [1] : []; }, contains: (node) => node === 'in-thread' });
  const els = { 'dm-pip-panel': el(true), 'thread-panel': el(true) };
  const listeners = [];
  global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  global.window = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
  global.t = (k) => k;
  global.document = {
    activeElement: state.focus || null,
    getElementById: (id) => (els[id] ||= el(false)),
    querySelector: () => null,
    querySelectorAll: (sel) => sel.split(',').map(s => s.trim()).filter(s => s.startsWith('#')).map(s => els[s.slice(1)]).filter(Boolean),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture === true) listeners.push(fn); },
  };
  const calls = [];
  const app = new Proxy({
    currentChannel: 'general',
    replyingTo: null,
    _recordingHotkeyFor: null,
    _dmPipReplyingTo: null,
    _bindAppChrome: ui._bindAppChrome,
    _bindThreadAndDmPanels: pip._bindThreadAndDmPanels,
    _closeThread: () => { calls.push('thread'); els['thread-panel'].on = false; },
    _closeDMPiP: () => { calls.push('dm'); els['dm-pip-panel'].on = false; },
    _jumpToLatest: () => calls.push('jump'),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  ui._setupUI.call(app);
  delete global.localStorage;
  delete global.window;
  delete global.t;
  const press = () => {
    let stopped = false;
    const e = { key: 'Escape', target: el(true), stopImmediatePropagation: () => { stopped = true; } };
    for (const fn of listeners) if (!stopped) fn(e);
  };
  return { calls, press };
}

test('with a thread docked beside the DM window, one press closes one of them', async () => {
  let r = await setupPage();
  r.press();
  assert.deepEqual(r.calls, ['dm']);
  r.press();
  assert.deepEqual(r.calls, ['dm', 'thread']);
  r = await setupPage({ focus: 'in-thread' });
  r.press();
  assert.deepEqual(r.calls, ['thread']);
});
