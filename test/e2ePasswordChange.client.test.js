'use strict';
// Changing the login password re-wraps the E2E key backup with a key from the
// new password, and set that key only in memory. A reload read the old one
// back (from haven_sync_key, or first from the copy the password prompt
// leaves in session storage), and used it against a backup it no longer opens.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

// Settings binds a few hundred controls; any id gets one that records its
// click handler.
function control(id, clicks) {
  return new Proxy({ id, value: '', textContent: '', className: '' }, {
    get(o, k) {
      if (k in o) return o[k];
      if (k === 'addEventListener') return (type, fn) => { if (type === 'click') clicks[id] = fn; };
      if (k === 'querySelectorAll') return () => [];
      if (k === 'querySelector') return () => null;
      if (k === 'classList') return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (k === 'style') return (o.style ||= { removeProperty() {} });
      if (k === 'dataset') return (o.dataset ||= {});
      return undefined;
    },
  });
}

async function changePassword(session) {
  const els = {};
  const clicks = {};
  const local = new Map([['haven_sync_key', 'wrap:old password']]);
  global.t = (k) => k;
  global.window = { matchMedia: () => ({ matches: false, addEventListener() {} }) };
  global.document = {
    getElementById: (id) => (els[id] ||= control(id, clicks)),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    documentElement: { hasAttribute: () => false, setAttribute() {} },
  };
  global.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, String(v)), removeItem: (k) => session.delete(k) };
  global.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, String(v)), removeItem: (k) => local.delete(k) };
  global.HavenE2E = { deriveWrappingKey: async (password) => `wrap:${password}` };
  global.fetch = async () => ({ ok: true, json: async () => ({ token: 'new token' }) });
  const rewrapped = [];
  const app = new Proxy({
    ...(await load('app-settings.js')),
    user: { id: 1 },
    socket: { auth: {} },
    e2e: { ready: true, reWrapKey: async (socket, key) => { rewrapped.push(key); } },
    _e2eWrappingKey: 'wrap:old password',
  }, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  app._bindSettings();
  document.getElementById('current-password').value = 'old password';
  document.getElementById('new-password').value = 'new password';
  document.getElementById('confirm-password').value = 'new password';
  await clicks['change-password-btn']();
  return { app, local, rewrapped };
}

test.afterEach(() => { for (const name of ['t', 'window', 'document', 'sessionStorage', 'localStorage', 'HavenE2E', 'fetch']) delete global[name]; });

test('a password change keeps the new key for a reload, in a tab unlocked from the prompt too', async () => {
  const session = new Map([['haven_e2e_wrap', 'wrap:old password']]);
  const { app, local, rewrapped } = await changePassword(session);
  assert.deepEqual(rewrapped, ['wrap:new password']);
  assert.equal(app._e2eWrappingKey, 'wrap:new password');
  assert.equal(local.get('haven_sync_key'), 'wrap:new password');
  assert.equal(session.get('haven_e2e_wrap'), 'wrap:new password');
});
