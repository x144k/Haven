'use strict';
// The sign-in page takes an SSO account's encryption passphrase (and an
// account's own passphrase) without checking it: the server never sees it.
// With keys already on the device, init() does not open the backup either,
// so a mistyped passphrase was kept and saved as haven_sync_key. An
// auto-login then used whatever haven_sync_key held without checking it,
// such a key or one the backup stopped opening after a change elsewhere.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

// typed: what the sign-in page took, or null for an auto-login. saved: the
// haven_sync_key an earlier sign-in, unlock or reset left. meanwhile: what
// another tab does while a key is being checked.
async function signIn({ typed, saved = null, user = { id: 1, isSso: true }, reachable = true, meanwhile = () => {} }) {
  const session = new Map(typed ? [['haven_e2e_wrap', `wrap:${typed}`]] : []);
  const local = new Map(saved ? [['haven_sync_key', saved]] : []);
  const log = [];
  const toasts = [];
  const synced = [];
  global.t = (key) => key;
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) };
  global.HavenE2E = class {
    async checkWrappingKey(socket, wrappingKey) {
      log.push('check');
      meanwhile(local);
      if (!reachable) return 'network';
      return wrappingKey === 'wrap:correct horse' ? 'ok' : 'bad-password';
    }
    // Keys are already on this device, so any key "works", as in the real init().
    async init(socket, wrappingKey) { log.push(`init ${wrappingKey}`); return true; }
  };
  const app = new Proxy({
    ...(await load('app-platform.js')),
    user,
    socket: {},
    _e2eWrappingKey: null,
    _e2eSetupListeners: async () => {},
    _updateE2EIndicator: () => {},
    _showToast: (key, kind) => toasts.push([key, kind]),
    // The server list sync, with its timers taken as set already.
    serverManager: { syncWithServer: async (token, key) => { synced.push(key); } },
    _serverSyncInterval: 1,
    _serverSyncVisibility: true,
  }, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  await app._initE2E();
  return { app, session, local, log, toasts, synced };
}

test.afterEach(() => { for (const name of ['t', 'sessionStorage', 'localStorage', 'HavenE2E']) delete global[name]; });

test('a passphrase from sign-in that does not open the backup is not kept', async () => {
  const { app, session, local, log, toasts } = await signIn({ typed: 'correct hoarse' });
  assert.deepEqual(log, ['check', 'init null']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(toasts, [['platform.e2e.earlier_passphrase_wrong', 'error']]);
});

test('a refused key also saved for auto-logins is dropped there too, not loaded back from it', async () => {
  const { app, local, log, toasts } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct hoarse' });
  assert.deepEqual(log, ['check', 'init null']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(toasts, [['platform.e2e.earlier_passphrase_wrong', 'error']]);
});

test('a different key saved for auto-logins is checked too, and used when it opens the backup', async () => {
  const { app, local, log, synced } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct horse' });
  assert.deepEqual(log, ['check', 'init null', 'check']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
  assert.deepEqual(synced, ['wrap:correct horse']);
});

test('a different saved key that does not open the backup either is removed as well', async () => {
  const { app, local, log, toasts, synced } = await signIn({ typed: 'correct hoarse', saved: 'wrap:old passphrase' });
  assert.deepEqual(log, ['check', 'init null', 'check']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(synced, []);
  assert.deepEqual(toasts, [['platform.e2e.earlier_passphrase_wrong', 'error']]);
});

test('the right passphrase from sign-in is kept as before', async () => {
  const { app, local, log, toasts } = await signIn({ typed: 'correct horse' });
  assert.deepEqual(log, ['check', 'init wrap:correct horse']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
  assert.deepEqual(toasts, []);
});

test('a login password, which the server checked, is not checked again', async () => {
  const { log } = await signIn({ typed: 'login password', user: { id: 1 } });
  assert.deepEqual(log, ['init wrap:login password']);
});

test('a passphrase that cannot be checked for want of the server is kept, as before', async () => {
  const { local, log } = await signIn({ typed: 'correct hoarse', reachable: false });
  assert.deepEqual(log, ['check', 'init wrap:correct hoarse']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct hoarse');
});

test('an auto-login does not use a saved key that no longer opens the backup, and removes it', async () => {
  const { app, local, log, toasts, synced } = await signIn({ typed: null, saved: 'wrap:old passphrase' });
  assert.deepEqual(log, ['init null', 'check']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(synced, []);
  assert.deepEqual(toasts, []);
});

test('an auto-login uses a saved key that opens the backup, as before', async () => {
  const { app, local, log, synced } = await signIn({ typed: null, saved: 'wrap:correct horse' });
  assert.deepEqual(log, ['init null', 'check']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
  assert.deepEqual(synced, ['wrap:correct horse']);
});

// The account went back to its login password on another device, which does
// not sign this one out, so the key saved here is still the passphrase's.
test('a login password account has its saved key checked too', async () => {
  const { app, local, log } = await signIn({ typed: null, saved: 'wrap:own passphrase', user: { id: 1 } });
  assert.deepEqual(log, ['init null', 'check']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
});

test('a saved key that cannot be checked for want of the server is used, as before', async () => {
  const { app, local } = await signIn({ typed: null, saved: 'wrap:correct hoarse', reachable: false });
  assert.equal(local.get('haven_sync_key'), 'wrap:correct hoarse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct hoarse');
});

test('a key another tab saves while the old one is checked stays saved', async () => {
  const { app, local } = await signIn({
    typed: null, saved: 'wrap:old passphrase', meanwhile: (store) => store.set('haven_sync_key', 'wrap:correct horse'),
  });
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, null);
});

test('an auto-login with no saved key checks nothing', async () => {
  const { app, log } = await signIn({ typed: null });
  assert.deepEqual(log, ['init null']);
  assert.equal(app._e2eWrappingKey, null);
});
