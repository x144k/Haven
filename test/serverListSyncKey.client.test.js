'use strict';
// On Haven Desktop the server bar pushes the server list to this server's
// encrypted backup on a first join, as soon as the Desktop app's list is
// merged, and Sync can run at any time. Both took the key from the
// passphrase typed at sign-in out of session storage before _initE2E had
// checked it, so a mistyped one locked the stored list.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;
const flush = () => new Promise((resolve) => setImmediate(resolve));

const RIGHT = 'wrap:correct horse';
let app;

// A first join on Haven Desktop, signed in with `typed` as the SSO passphrase.
async function desktopPage(typed) {
  const session = new Map([['haven_e2e_wrap', `wrap:${typed}`]]);
  const local = new Map();
  const elements = new Map();
  const pushed = [];
  const synced = [];
  global.t = (key) => key;
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) };
  global.window = { havenDesktop: {}, addEventListener: () => {} };
  global.document = {
    addEventListener: () => {},
    getElementById: (id) => {
      if (!elements.has(id)) {
        const listeners = {};
        elements.set(id, { listeners, style: {}, classList: { add() {}, remove() {} }, addEventListener: (type, fn) => { listeners[type] = fn; } });
      }
      return elements.get(id);
    },
  };
  global.HavenE2E = class {
    async checkWrappingKey(socket, wrappingKey) { return wrappingKey === RIGHT ? 'ok' : 'bad-password'; }
    async init() { return true; }
  };
  app = new Proxy({
    ...(await load('app-platform.js')),
    ...(await load('app-server-bar.js')),
    user: { id: 1, isSso: true },
    token: 'token',
    socket: {},
    _e2eWrappingKey: null,
    _serverBarInterval: null,
    _serverSyncInterval: null,
    _serverSyncVisibility: false,
    _e2eSetupListeners: async () => {},
    _updateE2EIndicator: () => {},
    _renderServerBar: () => {},
    _showToast: () => {},
    serverManager: {
      servers: [],
      bootstrappedFromDesktop: true,   // the Desktop app's servers were merged in
      startPolling() {},
      reconcileWithDesktop: async () => ({ added: 0, removed: 0, renamed: 0 }),
      checkAll: async () => {},
      _pushToServer: async (token, key) => { pushed.push(key); },
      syncWithServer: async (token, key) => { synced.push(key); return { ok: true, added: 0 }; },
    },
  }, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  return { pushed, synced, click: (id) => elements.get(id).listeners.click() };
}

test.afterEach(() => {
  clearInterval(app._serverBarInterval);
  clearInterval(app._serverSyncInterval);
  for (const name of ['t', 'sessionStorage', 'localStorage', 'window', 'document', 'HavenE2E']) delete global[name];
});

test('a first join on Desktop does not lock the stored server list with a mistyped passphrase', async () => {
  const { pushed, synced } = await desktopPage('correct hoarse');
  app._setupServerBar();
  await flush();
  assert.deepEqual(pushed, [], 'nothing is pushed before _initE2E has checked the passphrase');
  await app._initE2E();
  assert.deepEqual(pushed, []);
  assert.deepEqual(synced, []);
});

test('Sync does not use a passphrase _initE2E has not checked', async () => {
  const { pushed, synced, click } = await desktopPage('correct hoarse');
  app._setupServerBar();
  await flush();
  await click('sync-servers-btn');
  assert.deepEqual(synced, []);
  assert.deepEqual(pushed, []);
});

test('the right passphrase reaches the stored server list once _initE2E has kept it', async () => {
  const { pushed, synced } = await desktopPage('correct horse');
  await app._initE2E();
  assert.deepEqual(synced, [RIGHT]);
  app._setupServerBar();
  await flush();
  assert.deepEqual(pushed, [RIGHT], 'the first-join push uses the kept key');
});
