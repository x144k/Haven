'use strict';
// Edit is the third slot of the message hover bar on your own messages, as
// in Discord: the toolbar's default order puts Edit after Reply, and anyone
// else's message, which has no Edit, keeps Quote there. Settings saves the
// order at every start, so an order still equal to an earlier default takes
// the new one, once per browser; an order the member arranged is kept.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;
// Unknown _-methods are no-ops, as everywhere in these client tests.
const loose = { get: (o, k) => (k in o ? o[k] : () => {}) };

const OLD = ['react', 'reply', 'quote', 'thread', 'copy-link', 'pin', 'archive', 'nsfw', 'edit', 'delete'];
const NEW = ['react', 'reply', 'edit', 'quote', 'thread', 'copy-link', 'mark-unread', 'pin', 'archive', 'nsfw', 'delete'];
// Mark Unread is newer than every saved order here; a start adds it at the end.
const plusUnread = (order) => [...order, 'mark-unread'];

function storage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
}

test.afterEach(() => {
  for (const name of ['localStorage', 't', 'document']) delete global[name];
});

// One message drawn by _createMessageEl, by member 1 or member 2, in a
// channel or a DM; returns the actions on the bar and under ⋯.
async function bar({ own = true, dm = false, store = storage() } = {}) {
  const messages = await load('app-messages.js');
  global.localStorage = store;
  global.t = (k) => k;
  global.document = { createElement: () => ({ dataset: {}, className: '', classList: { add() {} } }) };
  const app = new Proxy({
    user: { id: 1, isAdmin: false },
    channels: [{ code: 'general' }, { code: 'dm', is_dm: true }],
    currentChannel: dm ? 'dm' : 'general',
    serverSettings: {},
    _nicknames: {},
    _escapeHtml: (s) => String(s),
    _messageNsfwToolbarHtml: () => '<button data-action="nsfw"></button>',
  }, loose);
  const el = messages._createMessageEl.call(app, { id: 5, user_id: own ? 1 : 2, username: 'ann', content: 'hi', created_at: '2026-12-08T10:00:00Z' }, null);
  const actions = (html) => [...(html || '').matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]);
  return {
    shown: actions(el.innerHTML.match(/<div class="msg-toolbar-group">(.*?)<\/div>/s)?.[1]),
    more: actions(el.innerHTML.match(/<div class="msg-toolbar-overflow">(.*?)<\/div>/s)?.[1]),
  };
}

// The page start's _setupToolbarIconPicker over the given saved settings;
// returns the order Settings lists and a click on its Reset button.
async function start(store) {
  const appearance = await load('app-appearance.js');
  global.localStorage = store;
  global.t = (k) => k;
  const on = {};
  const els = {};
  const node = (id) => {
    let rows = [];
    return {
      id, dataset: {}, value: '', textContent: '', rows: () => rows,
      set innerHTML(v) { rows = []; }, get innerHTML() { return ''; },
      appendChild: (row) => rows.push(row), querySelectorAll: () => [],
      addEventListener: (type, fn) => { on[`${id}:${type}`] = fn; },
    };
  };
  global.document = {
    documentElement: { dataset: {} },
    getElementById: (id) => (els[id] ||= node(id)),
    createElement: () => ({ className: '', innerHTML: '' }),
  };
  appearance._setupToolbarIconPicker.call(new Proxy({ currentChannel: null, socket: null }, loose));
  return {
    listed: () => els['toolbar-order-list'].rows().map((r) => r.innerHTML.match(/data-key="([^"]+)"/)[1]),
    reset: () => on['toolbar-order-reset-btn:click'](),
  };
}
const saved = (store) => JSON.parse(store.getItem('haven-toolbar-order'));

test('your own message shows Edit third on the bar; anyone else\'s keeps Quote there', async () => {
  assert.deepEqual((await bar()).shown, ['react', 'reply', 'edit']);
  assert.deepEqual((await bar()).more, ['quote', 'thread', 'mark-unread', 'nsfw', 'delete']);
  assert.deepEqual((await bar({ own: false })).shown, ['react', 'reply', 'quote']);
  assert.deepEqual((await bar({ own: false })).more, ['thread', 'mark-unread']);
  // In a DM, where there is no Thread, the same.
  assert.deepEqual((await bar({ dm: true })).shown, ['react', 'reply', 'edit']);
  assert.deepEqual((await bar({ dm: true, own: false })).shown, ['react', 'reply', 'quote']);
});

test('a new browser saves the order with Edit third, and Settings lists it so', async () => {
  const store = storage();
  const page = await start(store);
  assert.deepEqual(saved(store), NEW);
  assert.deepEqual(page.listed(), NEW);
  assert.deepEqual((await bar({ store })).shown, ['react', 'reply', 'edit']);
});

test('an order still equal to the old default gets Edit third, once per browser', async () => {
  const store = storage({ 'haven-toolbar-order': JSON.stringify(OLD) });
  const page = await start(store);
  assert.deepEqual(saved(store), NEW);
  assert.deepEqual(page.listed(), NEW);
  assert.deepEqual((await bar({ store })).shown, ['react', 'reply', 'edit']);
  // The member puts the old order back by hand: the next start keeps it.
  store.setItem('haven-toolbar-order', JSON.stringify(OLD));
  await start(store);
  assert.deepEqual(saved(store), plusUnread(OLD));
  assert.deepEqual((await bar({ store })).shown, ['react', 'reply', 'quote']);
});

test('an order saved before Copy link and NSFW were listed gets Edit third too', async () => {
  const before5821 = ['react', 'reply', 'quote', 'thread', 'pin', 'archive', 'edit', 'delete'];
  for (const order of [before5821, [...before5821, 'copy-link', 'nsfw']]) {
    const store = storage({ 'haven-toolbar-order': JSON.stringify(order) });
    await start(store);
    assert.deepEqual(saved(store), NEW, order.join());
  }
});

test('an order the member arranged is kept, and Reset gives the new default', async () => {
  const mine = ['reply', 'react', 'quote', 'thread', 'copy-link', 'pin', 'archive', 'nsfw', 'edit', 'delete'];
  const store = storage({ 'haven-toolbar-order': JSON.stringify(mine) });
  const page = await start(store);
  assert.deepEqual(saved(store), plusUnread(mine));
  assert.deepEqual(page.listed(), plusUnread(mine));
  assert.deepEqual((await bar({ store })).shown, ['reply', 'react', 'quote']);
  page.reset();
  assert.deepEqual(saved(store), NEW);
  assert.deepEqual(page.listed(), NEW);
});
