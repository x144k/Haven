'use strict';
// Settings can lock the key backup with a passphrase, or go back to the login
// password. Unlocking from the password prompt keeps the key it derived in
// session storage, and Settings left that old key there, so reloading the tab
// brought it back in place of the new one.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

async function setup(session) {
  const els = {};
  const clicks = {};
  const el = (id) => ({
    id, style: {}, value: '', textContent: '', className: '', disabled: false,
    addEventListener: (type, fn) => { if (type === 'click') clicks[id] = fn; },
  });
  const local = new Map();
  global.t = (k) => k;
  global.document = { getElementById: (id) => (els[id] ||= el(id)), querySelector: () => null };
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, String(v)), removeItem: (k) => local.delete(k) };
  global.HavenE2E = { deriveWrappingKey: async (passphrase) => `wrap:${passphrase}` };
  const app = new Proxy({
    ...(await load('app-settings.js')),
    user: { id: 1 },
    socket: {},
    e2e: { ready: true, reWrapKey: async () => {} },
    _e2eWrappingKey: 'wrap:login password',
  }, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  app._setupE2EPassphraseSection();
  const save = async (passphrase) => {
    els['e2e-pp-new'].value = passphrase;
    els['e2e-pp-confirm'].value = passphrase;
    clicks['e2e-pp-save-btn']();
    await new Promise(setImmediate);
  };
  return { app, local, save };
}

test.afterEach(() => { for (const name of ['t', 'document', 'sessionStorage', 'localStorage', 'HavenE2E']) delete global[name]; });

test('a new passphrase replaces the key a reload of this tab would read', async () => {
  const session = new Map([['haven_e2e_wrap', 'wrap:login password']]);
  const { app, local, save } = await setup(session);
  await save('new passphrase');
  assert.equal(app._e2eWrappingKey, 'wrap:new passphrase');
  assert.equal(local.get('haven_sync_key'), 'wrap:new passphrase');
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:new passphrase');
});

test('a tab with no key in session storage is not given one', async () => {
  const session = new Map();
  const { save } = await setup(session);
  await save('new passphrase');
  assert.equal(session.has('haven_e2e_wrap'), false);
});
