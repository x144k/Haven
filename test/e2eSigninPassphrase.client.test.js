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
// any tab does while a key is being checked. net.reachable can be
// changed before reconnect(), which stamps the connect as app-socket.js does
// and then fires 'connect'. during: 'check' or 'init' reconnects to a
// reachable server while that call is still waiting.
async function signIn({ typed, saved = null, user = { id: 1, isSso: true }, reachable = true, meanwhile = () => {}, during = null }) {
  const session = new Map(typed ? [['haven_e2e_wrap', `wrap:${typed}`]] : []);
  const local = new Map(saved ? [['haven_sync_key', saved]] : []);
  const log = [];
  const toasts = [];
  const synced = [];
  const net = { reachable };
  const onConnect = [];
  const socket = {
    connected: true,
    once: (event, fn) => { if (event === 'connect') onConnect.push(fn); },
    off: (event, fn) => { if (event === 'connect' && onConnect.includes(fn)) onConnect.splice(onConnect.indexOf(fn), 1); },
  };
  let app;
  const reconnect = () => {
    app._lastConnectTime += 1;
    return Promise.all(onConnect.splice(0).map((fn) => fn()));
  };
  const reconnectDuring = (step) => {
    if (during !== step) return;
    during = null;
    net.reachable = true;
    reconnect();
  };
  global.t = (key) => key;
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) };
  global.HavenE2E = class {
    async checkWrappingKey(socket, wrappingKey) {
      log.push('check');
      meanwhile(local, app);
      if (!net.reachable) { reconnectDuring('check'); return 'network'; }
      return wrappingKey === 'wrap:correct horse' ? 'ok' : 'bad-password';
    }
    // Keys are already on this device, so any key "works", as in the real init().
    async init(socket, wrappingKey) { log.push(`init ${wrappingKey}`); reconnectDuring('init'); return true; }
  };
  app = new Proxy({
    ...(await load('app-platform.js')),
    user,
    socket,
    _lastConnectTime: 1,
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
  await new Promise((resolve) => setImmediate(resolve));
  return { app, session, local, log, toasts, synced, net, onConnect, reconnect };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test.beforeEach(() => { test.mock.timers.enable({ apis: ['setTimeout'] }); });
test.afterEach(() => {
  test.mock.timers.reset();
  for (const name of ['t', 'sessionStorage', 'localStorage', 'HavenE2E']) delete global[name];
});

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

test('a passphrase that cannot be checked for want of the server is used here but not saved for auto-logins', async () => {
  const { app, session, local, log, toasts } = await signIn({ typed: 'correct hoarse', reachable: false });
  assert.deepEqual(log, ['check', 'init wrap:correct hoarse']);
  assert.equal(app._e2eWrappingKey, 'wrap:correct hoarse');
  assert.equal(local.has('haven_sync_key'), false);
  // Kept for a reload of this tab, which checks it again.
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:correct hoarse');
  assert.deepEqual(toasts, []);
});

test('an unchecked passphrase that the backup refuses at the reconnect is dropped', async () => {
  const { app, session, local, log, toasts, net, reconnect } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct hoarse', reachable: false });
  net.reachable = true;
  await reconnect();
  assert.deepEqual(log, ['check', 'init wrap:correct hoarse', 'check']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(toasts, [['platform.e2e.earlier_passphrase_wrong', 'error']]);
});

test('after a refusal at the reconnect, a different key saved for auto-logins is used, as an auto-login would use it', async () => {
  const { app, local, net, reconnect } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct horse', reachable: false });
  net.reachable = true;
  await reconnect();
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
});

test('after a refusal at the reconnect, a saved key the backup refuses too is not used, and is removed', async () => {
  const { app, local, log, net, reconnect } = await signIn({ typed: 'correct hoarse', saved: 'wrap:old passphrase', reachable: false });
  net.reachable = true;
  await reconnect();
  assert.deepEqual(log, ['check', 'init wrap:correct hoarse', 'check', 'check']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
});

test('an unchecked passphrase that opens the backup at the reconnect is saved for auto-logins', async () => {
  const { app, session, local, toasts, net, reconnect } = await signIn({ typed: 'correct horse', reachable: false });
  net.reachable = true;
  await reconnect();
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
  assert.deepEqual(toasts, []);
});

test('a reconnect while init() still waits on the server is not waited for again', async () => {
  const { local, log, onConnect } = await signIn({ typed: 'correct horse', reachable: false, during: 'init' });
  assert.deepEqual(log, ['check', 'init wrap:correct horse', 'check']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(onConnect.length, 0);
});

test('a reconnect during the check itself is not waited for again', async () => {
  const { app, local, log, toasts, onConnect } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct hoarse', reachable: false, during: 'check' });
  assert.deepEqual(log, ['check', 'init wrap:correct hoarse', 'check']);
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(toasts, [['platform.e2e.earlier_passphrase_wrong', 'error']]);
  assert.equal(onConnect.length, 0);
});

test('each reconnect asks again until the server answers', async () => {
  const { local, log, net, reconnect } = await signIn({ typed: 'correct horse', reachable: false });
  await reconnect();
  assert.equal(local.has('haven_sync_key'), false);
  net.reachable = true;
  await reconnect();
  assert.deepEqual(log, ['check', 'init wrap:correct horse', 'check', 'check']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  await reconnect();
  assert.equal(log.length, 4);
});

// The server dropped the request (its allowance for key lookups was spent)
// or could not read the backup, so the check gave up while the socket stayed
// connected, and no connect is coming.
test('a check that goes unanswered while the connection stays up is asked again after a while', async () => {
  const { session, local, log, net, onConnect } = await signIn({ typed: 'correct horse', reachable: false });
  net.reachable = true;
  test.mock.timers.tick(29999);
  await settle();
  assert.equal(log.length, 2);
  assert.equal(local.has('haven_sync_key'), false);
  test.mock.timers.tick(1);
  await settle();
  assert.deepEqual(log, ['check', 'init wrap:correct horse', 'check']);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
  assert.equal(session.has('haven_e2e_wrap'), false);
  // Nor does a later connect ask again.
  assert.equal(onConnect.length, 0);
});

test('a passphrase the backup refuses when asked again after a while is dropped, as at a reconnect', async () => {
  const { app, local, toasts, net } = await signIn({ typed: 'correct hoarse', saved: 'wrap:correct hoarse', reachable: false });
  net.reachable = true;
  test.mock.timers.tick(30000);
  await settle();
  assert.equal(local.has('haven_sync_key'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.deepEqual(toasts, [['platform.e2e.earlier_passphrase_wrong', 'error']]);
});

test('each unanswered try waits twice as long for the next, up to five minutes', async () => {
  const { log } = await signIn({ typed: 'correct horse', reachable: false });
  for (const wait of [30000, 60000, 120000, 240000, 300000, 300000]) {
    const tries = log.length;
    test.mock.timers.tick(wait - 1);
    await settle();
    assert.equal(log.length, tries);
    test.mock.timers.tick(1);
    await settle();
    assert.equal(log.length, tries + 1);
  }
});

test('a reconnect before the timer asks once, and calls the timer off', async () => {
  const { log, reconnect } = await signIn({ typed: 'correct horse', reachable: false });
  await reconnect();
  assert.equal(log.length, 3);
  // The reconnect's own unanswered try waits 60 s, and the first timer is gone.
  test.mock.timers.tick(30000);
  await settle();
  assert.equal(log.length, 3);
  test.mock.timers.tick(30000);
  await settle();
  assert.equal(log.length, 4);
});

test('while the socket is down the timer leaves the asking to the reconnect', async () => {
  const { app, local, log, net, reconnect } = await signIn({ typed: 'correct horse', reachable: false });
  app.socket.connected = false;
  test.mock.timers.tick(30000);
  await settle();
  assert.equal(log.length, 2);
  app.socket.connected = true;
  net.reachable = true;
  await reconnect();
  assert.equal(log.length, 3);
  assert.equal(local.get('haven_sync_key'), 'wrap:correct horse');
});

test('a key set meanwhile by an unlock, a reset or a password change is left alone at the reconnect', async () => {
  const { app, session, local, toasts, net, reconnect } = await signIn({ typed: 'correct horse', reachable: false });
  // What _useE2EWrappingKey does after a reset under a new passphrase.
  app._e2eWrappingKey = 'wrap:new passphrase';
  local.set('haven_sync_key', 'wrap:new passphrase');
  session.set('haven_e2e_wrap', 'wrap:new passphrase');
  net.reachable = true;
  await reconnect();
  assert.equal(local.get('haven_sync_key'), 'wrap:new passphrase');
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:new passphrase');
  assert.equal(app._e2eWrappingKey, 'wrap:new passphrase');
  assert.deepEqual(toasts, []);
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

// The check's fetch came before the backup was locked with the new key.
test('a key a password change sets while an auto-login checks the saved key is kept', async () => {
  const { app, local, synced } = await signIn({
    typed: null, saved: 'wrap:correct horse', user: { id: 1 },
    // What _useE2EWrappingKey does once the backup is locked with the new password.
    meanwhile: (store, app) => { app._e2eWrappingKey = 'wrap:new password'; store.set('haven_sync_key', 'wrap:new password'); },
  });
  assert.equal(app._e2eWrappingKey, 'wrap:new password');
  assert.equal(local.get('haven_sync_key'), 'wrap:new password');
  assert.deepEqual(synced, ['wrap:new password']);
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
