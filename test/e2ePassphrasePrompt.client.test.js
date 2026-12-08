'use strict';
// An account that unlocks encryption with a passphrase (SSO, or one of its
// own) had nothing check it in the prompt: with keys already on this device,
// init() does not open the backup, so any passphrase "unlocked", was kept,
// and a reload copied it over the saved key. A reset skipped init() and
// locked the new keys with whatever was typed, or with a key held from
// earlier without asking at all.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

const flush = () => new Promise(setImmediate);

// backup: the passphrase that opens the server's key backup, or null for none;
// broken: the backup does not decode. held: the key an auto-login read from
// haven_sync_key. A user without isSso signs in with a login password, which
// the server checks: 'login password' is the right one.
async function makeApp({ backup = 'correct horse', broken = false, reachable = true, held = null, resetWorks = true, user = { id: 1, isSso: true } } = {}) {
  const el = (extra = {}) => ({ style: {}, textContent: '', value: '', disabled: false, placeholder: '', focus() {}, ...extra });
  const parts = { 'h3 span': el(), '.e2e-pw-desc': el() };
  const elements = {
    'e2e-password-modal': el({ querySelector: (sel) => parts[sel] || null }),
    'e2e-pw-input': el(),
    'e2e-pw-error': el(),
    'e2e-pw-submit-btn': el(),
  };
  const session = new Map();
  const local = new Map(held ? [['haven_sync_key', held]] : []);
  const log = [];
  const checking = { gate: null };
  global.t = (key) => key;
  global.document = { getElementById: (id) => elements[id] || null };
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) };
  global.fetch = async (url, { body }) => ({ json: async () => ({ valid: JSON.parse(body).password === 'login password' }) });
  global.HavenE2E = class {
    static async deriveWrappingKey(passphrase) { return `wrap:${passphrase}`; }
    get ready() { return !!this._ready; }
    async _openDB() {}
    async checkWrappingKey(socket, wrappingKey) {
      log.push('check');
      if (checking.gate) await checking.gate;
      if (!reachable) return 'network';
      if (!backup) return 'no-backup';
      if (broken) return 'error';
      return wrappingKey === `wrap:${backup}` ? 'ok' : 'bad-password';
    }
    // With keys on this device, init() takes any key, as the real one does.
    async init(socket, wrappingKey) { log.push(`init ${wrappingKey}`); this._ready = true; return true; }
    async resetKeys(socket, wrappingKey) { log.push(`reset ${wrappingKey}`); if (resetWorks) this._ready = true; return resetWorks; }
    async publishKey() { return {}; }
  };
  const e2e = new HavenE2E();
  e2e._ready = true;
  const toasts = [];
  const app = new Proxy({
    ...(await load('app-platform.js')),
    _useE2EWrappingKey: (await load('app-settings.js'))._useE2EWrappingKey,
    user,
    socket: {},
    channels: [],
    e2e,
    _e2eWrappingKey: held,
    _dmPublicKeys: {},
    _e2ePwAttempts: [],
    _e2ePwPendingAction: null,
    _e2eResetPending: false,
    _e2ePwPrompt: 0,
    _e2ePwBusy: null,
    _e2ePwFirstKey: null,
    _activeDMPip: null,
    _e2eSetupListeners: async () => {},
    _appendE2ENotice: () => {},
    _showToast: (key, kind) => toasts.push([key, kind]),
  }, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  const enter = (passphrase) => { elements['e2e-pw-input'].value = passphrase; return app._submitE2EPassword(); };
  const said = () => elements['e2e-pw-error'].textContent;
  return { app, elements, session, local, log, toasts, checking, enter, said, parts };
}

// The prompt as the app opens it for a queued sync.
function openForSync(app, log) {
  app._e2ePwPendingAction = () => log.push('sync');
  app._showE2EPasswordModal();
}

// An auto-login on a device without keys, whose init() has failed and whose
// saved key is still being checked: check() ends that check. An unlock's
// init() restores the keys from the backup once opened() is called.
async function autoLoginWithoutKeys(app, checking, log) {
  let check;
  let opened;
  checking.gate = new Promise((resolve) => { check = resolve; });
  const opening = new Promise((resolve) => { opened = resolve; });
  HavenE2E.prototype.init = async function (socket, wrappingKey) {
    log.push(`init ${wrappingKey}`);
    this._serverBackupExists = false;
    if (!wrappingKey) return false;
    await opening;
    this._serverBackupExists = this._ready = true;
    return true;
  };
  app.e2e = null;
  app._e2eWrappingKey = null;
  const starting = app._initE2E();
  await flush();
  return { starting, check, opened };
}

test.afterEach(() => { for (const name of ['t', 'document', 'sessionStorage', 'localStorage', 'fetch', 'HavenE2E']) delete global[name]; });

test('with keys on this device, a passphrase that does not open the backup is refused and nothing is kept', async () => {
  const { app, elements, session, log, enter, said } = await makeApp();
  openForSync(app, log);
  await enter('wrong horse');
  assert.equal(said(), 'platform.e2e.incorrect_passphrase_other');
  assert.deepEqual(log, ['check']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(app._e2eWrappingKey, null);
  assert.equal(elements['e2e-password-modal'].style.display, 'flex');
  assert.equal(app._e2ePwAttempts.length, 1);
  await enter('correct horse');
  assert.deepEqual(log, ['check', 'check', 'init wrap:correct horse', 'sync']);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:correct horse');
});

test('on a device without keys, init() runs on the instance that checked the passphrase, which opened the backup', async () => {
  const { app, log, enter } = await makeApp();
  // An auto-login with no keys here leaves no instance (_initE2E).
  app.e2e = null;
  const ran = [];
  const { checkWrappingKey, init } = HavenE2E.prototype;
  HavenE2E.prototype.checkWrappingKey = function (...args) { ran.push(this); return checkWrappingKey.apply(this, args); };
  HavenE2E.prototype.init = function (...args) { ran.push(this); return init.apply(this, args); };
  openForSync(app, log);
  await enter('correct horse');
  assert.deepEqual(log, ['check', 'init wrap:correct horse', 'sync']);
  assert.equal(ran.length, 2);
  assert.equal(ran[0], ran[1]);
  assert.equal(app.e2e, ran[0]);
});

// The check of the saved key waits for the server, up to 30 seconds when it
// does not answer, as here: the saved key is then used. An unlock or a reset
// from the prompt meanwhile ran on the instance the auto-login dropped once
// the check ended, and that key was replaced with the saved one.
test('an unlock while an auto-login checks the saved key keeps its keys and its key', async () => {
  const { app, log, toasts, checking, enter, said } = await makeApp({ user: { id: 1 }, held: 'wrap:old password', reachable: false });
  // Publishes the key, as the real one does.
  app._e2eSetupListeners = async function () { await this.e2e.publishKey(this.socket); };
  const { starting, check, opened } = await autoLoginWithoutKeys(app, checking, log);
  app._requireE2E(() => log.push('action'));
  const unlocking = enter('login password');
  await flush();
  assert.deepEqual(log, ['init null', 'check', 'init wrap:login password']);
  check();
  await starting;
  opened();
  await unlocking;
  assert.equal(said(), '');
  assert.equal(app.e2e?.ready, true);
  assert.equal(app._e2eWrappingKey, 'wrap:login password');
  assert.deepEqual(log, ['init null', 'check', 'init wrap:login password', 'action']);
  assert.deepEqual(toasts, [['platform.e2e.unlocked', 'success']]);
});

test('a reset while an auto-login checks the saved key keeps the new keys and their key', async () => {
  const { app, local, log, checking, enter } = await makeApp({ user: { id: 1 }, held: 'wrap:old password', reachable: false });
  const { starting, check } = await autoLoginWithoutKeys(app, checking, log);
  await app._performE2EKeyReset();
  await enter('login password');
  await flush();
  assert.deepEqual(log, ['init null', 'check', 'reset wrap:login password']);
  check();
  await starting;
  assert.equal(app.e2e?.ready, true);
  assert.equal(app._e2eWrappingKey, 'wrap:login password');
  assert.equal(local.get('haven_sync_key'), 'wrap:login password');
});

test('a reset asks for the passphrase though one is held, and goes ahead at once with one that opens the backup', async () => {
  const { app, session, log, enter, parts } = await makeApp({ held: 'wrap:held from sign-in' });
  await app._performE2EKeyReset();
  assert.deepEqual(log, []);
  assert.equal(parts['.e2e-pw-desc'].textContent, 'platform.e2e.reset_passphrase_desc');
  await enter('correct horse');
  await flush();
  assert.deepEqual(log, ['check', 'reset wrap:correct horse']);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:correct horse');
});

test('a reset with a passphrase that does not open the backup takes it only when typed twice', async () => {
  const { app, elements, session, log, enter, said } = await makeApp();
  await app._performE2EKeyReset();
  await enter('a new passphrase');
  assert.equal(said(), 'platform.e2e.passphrase_confirm_reset');
  assert.equal(elements['e2e-pw-input'].value, '');
  assert.deepEqual(log, ['check']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  await enter('a new passphrase');
  await flush();
  assert.deepEqual(log, ['check', 'reset wrap:a new passphrase']);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:a new passphrase');
  assert.equal(app._e2ePwAttempts.length, 0);
});

test('a reset to a new passphrase is kept for auto-logins, which would otherwise load the old key', async () => {
  const { app, session, local, log, enter } = await makeApp({ held: 'wrap:forgotten' });
  await app._performE2EKeyReset();
  await enter('a new passphrase');
  await enter('a new passphrase');
  await flush();
  assert.deepEqual(log, ['check', 'reset wrap:a new passphrase']);
  assert.equal(local.get('haven_sync_key'), 'wrap:a new passphrase');
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:a new passphrase');
  assert.equal(app._e2eWrappingKey, 'wrap:a new passphrase');
});

test('a reset to a new passphrase that fails does not keep it, and leaves the held key as it was', async () => {
  const { app, session, local, log, enter } = await makeApp({ held: 'wrap:forgotten', resetWorks: false });
  await app._performE2EKeyReset();
  await enter('a new passphrase');
  await enter('a new passphrase');
  await flush();
  assert.deepEqual(log, ['check', 'reset wrap:a new passphrase']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(local.get('haven_sync_key'), 'wrap:forgotten');
  assert.equal(app._e2eWrappingKey, 'wrap:forgotten');
});

test('a reset that fails still keeps a passphrase that opened the backup, as an unlock would', async () => {
  const { app, session, local, log, enter } = await makeApp({ held: 'wrap:stale', resetWorks: false });
  await app._performE2EKeyReset();
  await enter('correct horse');
  await flush();
  assert.deepEqual(log, ['check', 'reset wrap:correct horse']);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
  assert.equal(local.get('haven_sync_key'), 'wrap:stale');
});

test('a reset that fails still keeps a login password the server checked', async () => {
  const { app, session, log, enter } = await makeApp({ user: { id: 1 }, resetWorks: false });
  await app._performE2EKeyReset();
  await enter('login password');
  await flush();
  assert.deepEqual(log, ['reset wrap:login password']);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:login password');
  assert.equal(app._e2eWrappingKey, 'wrap:login password');
});

test('a reset that cannot open the key store on this device says so and still keeps a checked passphrase', async () => {
  const { app, session, log, toasts, enter } = await makeApp();
  app.e2e = null;
  HavenE2E.prototype._openDB = async () => { throw new Error('IndexedDB blocked'); };
  await app._performE2EKeyReset();
  await enter('correct horse');
  await flush();
  assert.deepEqual(log, ['check']);
  assert.deepEqual(toasts, [['platform.e2e.reset_failed_detail', 'error']]);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:correct horse');
  assert.equal(app._e2eWrappingKey, 'wrap:correct horse');
});

test('a backup that does not decode stops an unlock but not a reset, which replaces it', async () => {
  const { app, elements, session, log, enter, said } = await makeApp({ broken: true });
  openForSync(app, log);
  await enter('correct horse');
  assert.equal(said(), 'platform.e2e.unexpected_error');
  assert.equal(elements['e2e-pw-input'].value, 'correct horse');
  assert.deepEqual(log, ['check']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(app._e2ePwAttempts.length, 0);
  app._closeE2EPasswordModal();
  await app._performE2EKeyReset();
  await enter('a new passphrase');
  assert.equal(said(), 'platform.e2e.passphrase_confirm_reset');
  await enter('a new passphrase');
  await flush();
  assert.deepEqual(log, ['check', 'check', 'reset wrap:a new passphrase']);
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:a new passphrase');
});

test('a second entry that does not match is checked afresh and must be typed again', async () => {
  const { app, log, enter, said } = await makeApp();
  await app._performE2EKeyReset();
  await enter('a new passphrase');
  await enter('another passphrase');
  assert.equal(said(), 'platform.e2e.passphrase_confirm_mismatch');
  assert.deepEqual(log, ['check', 'check']);
  await enter('another passphrase');
  await flush();
  assert.deepEqual(log, ['check', 'check', 'reset wrap:another passphrase']);
});

test('with no backup on the server, the passphrase that will lock one needs 8 characters, typed twice', async () => {
  const { app, log, enter, said } = await makeApp({ backup: null });
  openForSync(app, log);
  await enter('short');
  assert.equal(said(), 'settings.e2e_passphrase.too_short');
  await enter('long enough');
  assert.equal(said(), 'platform.e2e.passphrase_confirm_new');
  assert.deepEqual(log, ['check', 'check']);
  await enter('long enough');
  assert.deepEqual(log, ['check', 'check', 'init wrap:long enough', 'sync']);
});

test('when the server cannot be reached nothing is kept, the entry stays, and no attempt is used', async () => {
  const { app, elements, session, log, enter, said } = await makeApp({ reachable: false });
  openForSync(app, log);
  await enter('correct horse');
  assert.equal(said(), 'platform.e2e.errors.network');
  assert.equal(elements['e2e-pw-input'].value, 'correct horse');
  assert.deepEqual(log, ['check']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.equal(app._e2ePwAttempts.length, 0);
});

test('pressing Enter again while the passphrase is being checked sends it once', async () => {
  const { app, log, checking, enter, said } = await makeApp();
  await app._performE2EKeyReset();
  let release;
  checking.gate = new Promise((resolve) => { release = resolve; });
  const first = enter('a new passphrase');
  const second = enter('a new passphrase');
  release();
  await Promise.all([first, second]);
  await flush();
  assert.deepEqual(log, ['check']);
  assert.equal(said(), 'platform.e2e.passphrase_confirm_reset');
});

// A key change in another session asks for the passphrase to sync, and can
// open the prompt over one a reset opened. The unlock then synced nothing
// and reset the keys, under a toast that said it would sync.
test('a key change elsewhere that opens the prompt over a reset prompt disarms the reset, and the unlock syncs', async () => {
  const { app, log, toasts, enter, parts } = await makeApp();
  const handlers = {};
  app.socket = { on: (ev, fn) => { handlers[ev] = fn; } };
  app._e2eListenersAttached = false;
  app._syncE2EFromServer = () => log.push('sync');
  await (await load('app-platform.js'))._e2eSetupListeners.call(app);
  await app._performE2EKeyReset();
  await handlers['e2e-key-sync']();
  assert.deepEqual(toasts, [['platform.e2e.keys_changed', 'error']]);
  assert.equal(parts['.e2e-pw-desc'].textContent, 'platform.e2e.passphrase_desc');
  await enter('correct horse');
  await flush();
  assert.deepEqual(log, ['check', 'init wrap:correct horse', 'sync']);
});

test('closing the prompt while the passphrase is being checked keeps and resets nothing', async () => {
  const { app, session, log, toasts, checking, enter } = await makeApp();
  await app._performE2EKeyReset();
  let release;
  checking.gate = new Promise((resolve) => { release = resolve; });
  const pending = enter('correct horse');
  await flush();
  app._closeE2EPasswordModal();
  release();
  await pending;
  await flush();
  assert.deepEqual(log, ['check']);
  assert.equal(session.has('haven_e2e_wrap'), false);
  assert.deepEqual(toasts, []);
});
