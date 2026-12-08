'use strict';
// The encryption password prompt is opened for something: syncing keys
// after a conflict or a key change in another session, recovering from the
// backup, showing the verification code, or changing what locks the key
// backup in Settings. Unlocking used to close the prompt first, and closing
// it forgets what it was opened for, so none of these ran.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

const BOB_KEY = { kty: 'EC', crv: 'P-256', x: 'bbb', y: 'BBB' };
const flush = () => new Promise(setImmediate);
// The key the server holds, as published and in the backup, whether it
// answers a key publish, and how often this device synced from the backup.
let server;

async function makeApp() {
  const el = (extra = {}) => ({
    style: {}, textContent: '', innerHTML: '', value: '', disabled: false,
    focus() {}, addEventListener() {}, querySelector: () => el(), ...extra,
  });
  const elements = {
    'e2e-password-modal': el({ style: { display: 'flex' }, querySelector: () => null }),
    'e2e-pw-input': el(),
    'e2e-pw-error': el(),
    'e2e-pw-submit-btn': el(),
  };
  global.document = {
    getElementById: (id) => elements[id] || null,
    createElement: () => el(),
    body: { appendChild: (node) => { elements[node.id] = node; } },
  };
  const handlers = {};
  const emitted = [];
  const log = [];
  const toasts = [];
  const base = {
    ...(await load('app-platform.js')),
    // An SSO account unlocks with a passphrase the server never sees, so
    // nothing is fetched: the fake key backup below opens only with the
    // right one.
    user: { id: 1, isSso: true },
    channels: [{ code: 'dm000001', is_dm: 1, dm_target: { id: 7, username: 'bob' } }],
    currentChannel: 'dm000001',
    socket: {
      on: (ev, fn) => { (handlers[ev] ||= []).push(fn); },
      off: (ev, fn) => { handlers[ev] = handlers[ev].filter((h) => h !== fn); },
      emit: (ev, data) => {
        emitted.push(ev);
        if (ev === 'get-public-key') setImmediate(() => [...handlers['public-key-result']].forEach((h) => h({ userId: data.userId, jwk: BOB_KEY })));
      },
    },
    e2e: null,
    _dmPublicKeys: {},
    _pendingKeyReqs: {},
    _e2eNoKey: new Set(),
    _e2eListenersAttached: false,
    _oldestMsgId: null,
    _activeDMPip: null,
    _e2ePwAttempts: [],
    _e2ePwPendingAction: null,
    _e2eResetPending: false,
    _e2ePwPrompt: 1,
    _e2ePwBusy: null,
    _e2ePwFirstKey: null,
    // Resolves later, as publishing the key does.
    _e2eSetupListeners: async () => { await null; log.push('listeners'); },
    _showToast: (key, kind) => toasts.push([key, kind]),
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  const unlockWith = (passphrase) => { elements['e2e-pw-input'].value = passphrase; return app._submitE2EPassword(); };
  const sent = (name) => emitted.filter((ev) => ev === name).length;
  return { app, elements, handlers, log, toasts, sent, unlockWith };
}

// The real key publish and its conflict handling, on a device that loaded
// its keys at sign-in without a password, in a channel that is not a DM.
async function withRealSetup(app) {
  app._e2eSetupListeners = (await load('app-platform.js'))._e2eSetupListeners;
  app._e2eListenersAttached = false;
  app._e2eWrappingKey = null;
  app.channels.push({ code: 'general1', is_dm: 0 });
  app.currentChannel = 'general1';
  app.e2e = new HavenE2E();
  app.e2e._ready = true;
}
const syncToasts = (toasts) => toasts.filter(([key]) => key === 'platform.e2e.keys_synced_device').length;

// Binds the app's buttons (app-ui.js) and returns their click handlers by id.
async function bindButtons(app, elements) {
  const clicks = {};
  const doc = global.document;
  global.localStorage = { getItem: () => null, setItem() {} };
  global.window = {};
  global.document = {
    ...doc,
    getElementById: (id) => doc.getElementById(id) || {
      style: {}, value: '',
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      addEventListener: (type, fn) => { if (type === 'click') clicks[id] = fn; },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  try {
    app._bindAppChrome = (await load('app-ui.js'))._bindAppChrome;
    app._bindAppChrome();
  } finally {
    global.document = doc;
  }
  elements['e2e-dropdown'] = { style: {} };
  return clicks;
}

test.beforeEach(() => {
  server = { key: 'B', syncs: 0, answers: true };
  global.t = (key) => key;
  global.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  global.HavenE2E = class {
    static async deriveWrappingKey(passphrase) { return `wrap:${passphrase}`; }
    get ready() { return !!this._ready; }
    async init(socket, wrappingKey) { this._ready = wrappingKey === 'wrap:correct horse'; return this._ready; }
    async checkWrappingKey(socket, wrappingKey) { return wrappingKey === 'wrap:correct horse' ? 'ok' : 'bad-password'; }
    async publishKey() { return { ok: true, conflict: false }; }
    requestPartnerKey(socket, userId) {
      return new Promise((resolve) => {
        const answer = (data) => { if (data.userId === userId) { socket.off('public-key-result', answer); resolve(data.jwk); } };
        socket.on('public-key-result', answer);
        socket.emit('get-public-key', { userId });
      });
    }
    async getVerificationCode() { return '12345 67890'; }
    // This device starts with key A. Only the right passphrase opens the
    // backup, and a forced publish replaces the server's key.
    key = 'A';
    async publishKey(socket, force = false) {
      if (!server.answers) return { ok: false, conflict: false };
      if (force) server.key = this.key;
      return this.key === server.key ? { ok: true, conflict: false } : { ok: false, conflict: true };
    }
    async syncFromServer(socket, wrappingKey) {
      if (wrappingKey !== 'wrap:correct horse') return { ok: false, reason: 'bad-password' };
      server.syncs++;
      this.key = server.key;
      return { ok: true, reason: 'synced' };
    }
  };
});
test.afterEach(() => { for (const name of ['t', 'document', 'sessionStorage', 'HavenE2E', 'localStorage', 'window']) delete global[name]; });

test('unlocking runs what the prompt was opened for, once the keys are set up', async () => {
  const { app, elements, log, unlockWith } = await makeApp();
  app._e2ePwPendingAction = () => log.push('sync');
  await unlockWith('correct horse');
  assert.deepEqual(log, ['listeners', 'sync']);
  assert.equal(elements['e2e-password-modal'].style.display, 'none');
  assert.equal(app._e2ePwPendingAction, null);
});

test('a passphrase that does not unlock keeps the prompt, and the right one then runs what it was opened for', async () => {
  const { app, elements, log, unlockWith } = await makeApp();
  app._e2ePwPendingAction = () => log.push('sync');
  await unlockWith('wrong horse');
  assert.deepEqual(log, []);
  assert.equal(elements['e2e-password-modal'].style.display, 'flex');
  await unlockWith('correct horse');
  assert.deepEqual(log, ['listeners', 'sync']);
});

test('Cancel while the unlock is still going runs nothing', async () => {
  const { app, log, unlockWith } = await makeApp();
  app._e2ePwPendingAction = () => log.push('sync');
  app._e2eSetupListeners = async () => app._closeE2EPasswordModal();
  await unlockWith('correct horse');
  assert.deepEqual(log, []);
});

test('Verify Encryption asked for while locked shows the code once unlocked', async () => {
  const { app, elements, toasts, unlockWith } = await makeApp();
  app._requireE2E(() => app._showE2EVerification());
  await unlockWith('correct horse');
  await flush();
  await flush();
  assert.deepEqual(toasts, [['platform.e2e.unlocked', 'success']]);
  assert.match(elements['e2e-verify-overlay']?.innerHTML || '', /12345 67890/);
});

test('Verify Encryption shows the DM it was asked in, though another channel is open once unlocked', async () => {
  const { app, elements, toasts, unlockWith } = await makeApp();
  app.channels.push({ code: 'general1', is_dm: 0 });
  const clicks = await bindButtons(app, elements);
  clicks['e2e-verify-btn']();
  app.currentChannel = 'general1';
  await unlockWith('correct horse');
  await flush();
  await flush();
  assert.deepEqual(toasts, [['platform.e2e.unlocked', 'success']]);
  assert.match(elements['e2e-verify-overlay']?.innerHTML || '', /12345 67890/);
});

// Unlocking publishes the key again and syncs at once if the server still
// holds another one. The sync the prompt was opened for used to run after
// that as well, with a second "synced from another device" toast.
test('a key conflict found while locked syncs once on unlocking, with one toast', async () => {
  const { app, elements, toasts, unlockWith } = await makeApp();
  await withRealSetup(app);
  await app._e2eSetupListeners();
  assert.equal(elements['e2e-password-modal'].style.display, 'flex');
  await unlockWith('correct horse');
  await flush();
  assert.equal(server.syncs, 1);
  assert.equal(syncToasts(toasts), 1);
  assert.equal(app.e2e.key, 'B');
});

test('a key change in another session, seen while locked, syncs once on unlocking, with one toast', async () => {
  const { app, elements, handlers, toasts, unlockWith } = await makeApp();
  server.key = 'A';
  await withRealSetup(app);
  await app._e2eSetupListeners();
  // Another session resets its keys, and the server tells this one.
  server.key = 'C';
  await handlers['e2e-key-sync'][0]();
  assert.equal(elements['e2e-password-modal'].style.display, 'flex');
  await unlockWith('correct horse');
  await flush();
  assert.equal(server.syncs, 1);
  assert.equal(syncToasts(toasts), 1);
  assert.equal(app.e2e.key, 'C');
});

test('the queued sync still runs when the publish made on unlocking gets no answer', async () => {
  const { app, toasts, unlockWith } = await makeApp();
  await withRealSetup(app);
  await app._e2eSetupListeners();
  server.answers = false;
  await unlockWith('correct horse');
  await flush();
  assert.equal(server.syncs, 1);
  assert.equal(syncToasts(toasts), 1);
  assert.equal(app.e2e.key, 'B');
});

test('Verify right after the first unlock asks for the partner key once and reloads the DM once', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { app, elements, sent, unlockWith } = await makeApp();
  server.key = 'A';
  // The first key setup in a tab asks for the key of a DM already drawn,
  // and each answer reloads the DM (dmKeysLoading.client.test.js).
  app._e2eSetupListeners = (await load('app-platform.js'))._e2eSetupListeners;
  app._oldestMsgId = 1;
  app._requireE2E(() => app._showE2EVerification());
  await unlockWith('correct horse');
  await flush();
  await flush();
  assert.match(elements['e2e-verify-overlay']?.innerHTML || '', /12345 67890/);
  assert.equal(sent('get-public-key'), 1);
  assert.equal(sent('get-messages'), 1);
});
