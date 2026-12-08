'use strict';
// Alt+Up and Alt+Down switch to the channel above or below, and with Shift
// to the unread one. They did it with a modal or the quick switcher open
// too, so the channel changed behind the encryption password prompt.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

async function setup() {
  const el = (id) => {
    const node = {
      id, style: {}, value: '', textContent: '',
      classList: { toggle() {}, contains: () => false },
      addEventListener() {},
      focus() {},
      // Empty for a display:none element, as in the browser.
      getClientRects: () => (node.style.display === 'none' ? [] : [1]),
    };
    return node;
  };
  const els = {};
  // Modals from app.html, in the page from the start and hidden until opened.
  const modals = ['settings-modal', 'e2e-password-modal'];
  for (const id of modals) {
    els[id] = el(id);
    els[id].style.display = 'none';
  }
  // The quick switcher is only in the page while it is open.
  const page = { switcher: null };
  const listeners = [];
  global.localStorage = { getItem: () => null };
  global.window = {};
  global.t = (k) => k;
  global.document = {
    getElementById: (id) => (els[id] ||= el(id)),
    querySelector: () => null,
    querySelectorAll: (sel) => sel.split(', ').flatMap((s) => (s === '.modal-overlay' ? modals.map((id) => els[id])
      : s === '#quick-switcher-overlay' && page.switcher ? [page.switcher] : [])),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture !== true) listeners.push(fn); },
  };
  const calls = [];
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-platform.js')),
    currentChannel: 'general',
    user: { id: 1 },
    e2e: null,
    _navigateChannel: (dir) => calls.push(['channel', dir]),
    _navigateUnreadChannel: (dir) => calls.push(['unread', dir]),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  app._bindAppChrome();
  delete global.localStorage;
  delete global.window;
  // Returns whether the key's default was cancelled.
  const press = (key, shiftKey = false) => {
    let prevented = false;
    const e = { key, altKey: true, shiftKey, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: () => { prevented = true; } };
    listeners.forEach((fn) => fn(e));
    return prevented;
  };
  return { app, el, page, calls, press };
}

test('Alt+Up and Alt+Down switch channels, and with Shift unread ones, when nothing is open', async () => {
  const { calls, press } = await setup();
  assert.equal(press('ArrowUp'), true);
  assert.equal(press('ArrowDown'), true);
  assert.equal(press('ArrowUp', true), true);
  assert.equal(press('ArrowDown', true), true);
  assert.deepEqual(calls, [['channel', -1], ['channel', 1], ['unread', -1], ['unread', 1]]);
});

test('with the encryption password prompt open they leave the channel alone', async () => {
  const { app, calls, press } = await setup();
  app._requireE2E(() => {});
  assert.equal(press('ArrowUp'), false);
  assert.equal(press('ArrowDown'), false);
  assert.equal(press('ArrowUp', true), false);
  assert.equal(press('ArrowDown', true), false);
  assert.deepEqual(calls, []);
  app._closeE2EPasswordModal();
  press('ArrowDown');
  assert.deepEqual(calls, [['channel', 1]]);
});

test('with the quick switcher open they leave the channel alone', async () => {
  const { el, page, calls, press } = await setup();
  page.switcher = el('quick-switcher-overlay');
  press('ArrowDown');
  press('ArrowDown', true);
  assert.deepEqual(calls, []);
});
