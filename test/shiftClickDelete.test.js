'use strict';

// Shift+click on a message's Delete button deletes it without the confirm
// prompt, as in Discord: in the channel, on a thread reply and in the DM
// window. A plain click still asks first, and a protected message is still
// refused.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const load = async (file) => (await import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'modules', file)).href)).default;

// A container that keeps its listeners so a test can send it a click.
function container() {
  const listeners = [];
  return {
    listeners,
    addEventListener: (type, fn) => { if (type === 'click') listeners.push(fn); },
    querySelector: () => null,
    querySelectorAll: () => [],
    classList: { contains: () => false, add() {}, remove() {} },
    style: {},
  };
}

// A Delete button inside a message row; `rowSelector` is what the handler
// looks the row up with, `actionSelector` how it finds the button.
function deleteButton(actionSelector, rowSelector, archived = false) {
  const row = { dataset: { msgId: '42', ...(archived ? { archived: '1' } : {}) } };
  const btn = {
    dataset: actionSelector === '[data-thread-action]' ? { threadAction: 'delete' } : { action: 'delete' },
    closest: (sel) => (sel === actionSelector ? btn : sel === rowSelector ? row : null),
  };
  return btn;
}

function makeApp(confirmAnswer) {
  const calls = [];
  const app = new Proxy({
    _moveSelectionActive: false,
    socket: { emit: (name, data) => calls.push([name, data.messageId]) },
    _showConfirmModal: async () => { calls.push(['confirm']); return confirmAnswer; },
    _retentionNotice: async () => '',
    _inDmChannel: () => false,
    _showToast: (msg) => calls.push(['toast', msg]),
  }, { get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  return { app, calls };
}

async function click(box, target, shiftKey) {
  const e = { target, shiftKey, preventDefault() {}, stopPropagation() {} };
  for (const fn of box.listeners) await fn(e);
}

async function channelAndThread() {
  const actions = await load('app-message-actions.js');
  const els = { messages: container(), 'thread-messages': container() };
  globalThis.t = (k) => k;
  globalThis.document = { getElementById: (id) => els[id] || null, addEventListener() {} };
  return { actions, els, done: () => { delete globalThis.document; delete globalThis.t; } };
}

test('Shift+click on Delete in the channel deletes without asking', async () => {
  const { actions, els, done } = await channelAndThread();
  const { app, calls } = makeApp(false);
  actions._bindMessageActions.call(app);
  await click(els.messages, deleteButton('[data-action]', '.message, .message-compact'), true);
  done();
  assert.deepEqual(calls, [['delete-message', 42]]);
});

test('a plain click on Delete in the channel still asks first', async () => {
  const { actions, els, done } = await channelAndThread();
  const { app, calls } = makeApp(false);
  actions._bindMessageActions.call(app);
  await click(els.messages, deleteButton('[data-action]', '.message, .message-compact'), false);
  done();
  assert.deepEqual(calls, [['confirm']]);
});

test('Shift+click still refuses a protected message', async () => {
  const { actions, els, done } = await channelAndThread();
  const { app, calls } = makeApp(true);
  actions._bindMessageActions.call(app);
  await click(els.messages, deleteButton('[data-action]', '.message, .message-compact', true), true);
  done();
  assert.deepEqual(calls, [['toast', 'app.messages.protected_no_delete']]);
});

test('Shift+click on Delete on a thread reply deletes without asking', async () => {
  const { actions, els, done } = await channelAndThread();
  const { app, calls } = makeApp(false);
  actions._bindMessageActions.call(app);
  await click(els['thread-messages'], deleteButton('[data-thread-action]', '.thread-message'), true);
  done();
  assert.deepEqual(calls, [['delete-message', 42]]);
});

test('Shift+click on Delete in the DM window deletes without asking', async () => {
  const pip = await load('app-pip-panels.js');
  const box = container();
  globalThis.t = (k) => k;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
  globalThis.document = { getElementById: (id) => (id === 'dm-pip-messages' ? box : null), querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
  const { app, calls } = makeApp(false);
  pip._bindThreadAndDmPanels.call(app);
  await click(box, deleteButton('[data-action]', '.message, .message-compact'), true);
  for (const k of ['document', 'window', 'localStorage', 't']) delete globalThis[k];
  assert.deepEqual(calls, [['delete-message', 42]]);
});
