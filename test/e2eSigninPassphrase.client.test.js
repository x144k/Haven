'use strict';
// The sign-in page takes an SSO account's encryption passphrase (and an
// account's own passphrase) without checking it: the server never sees it.
// With keys already on the device, init() does not open the backup either,
// so a mistyped passphrase was kept and saved as haven_sync_key.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

// saved: the haven_sync_key an earlier sign-in, unlock or reset left.
async function signIn({ typed, saved = null, user = { id: 1, isSso: true }, reachable = true }) {
  const session = new Map([['haven_e2e_wrap', `wrap:${typed}`]]);
  const local = new Map(saved ? [['haven_sync_key', saved]] : []);
  const log = [];
  const toasts = [];
  global.t = (key) => key;
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) };
  global.HavenE2E = class {
    async checkWrappingKey(socket, wrappingKey) {
      log.push('check');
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
  }, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  await app._initE2E();
  return { app, session, local, log, toasts };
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

test('a different key saved for auto-logins is still used, as an auto-login would use it', async () => {
  const { app, local, log } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct horse' });
  assert.deepEqual(log, ['check', 'init null']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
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
