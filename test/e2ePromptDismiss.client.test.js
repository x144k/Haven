'use strict';
// Escape, Back (the mouse button, or the phone's in the mobile app) and the ✕
// hide the encryption password prompt without going through Cancel. A key
// reset the prompt was opened for stayed armed, so the next unlock reset the
// keys whatever it was for.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

async function setup() {
  const el = (id) => {
    const on = {};
    return {
      id, style: {}, value: '', textContent: '',
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      addEventListener: (type, fn) => { (on[type] ||= []).push(fn); },
      dispatchEvent: (ev) => { (on[ev.type] || []).forEach((fn) => fn(ev)); return true; },
      remove() {},
      getClientRects: () => [],
    };
  };
  const els = {};
  const keydown = [];
  global.localStorage = { getItem: () => null, setItem() {} };
  global.window = {};
  global.t = (k) => k;
  global.document = {
    getElementById: (id) => (els[id] ||= el(id)),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.modal-overlay' ? [els['e2e-password-modal']] : []),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture !== true) keydown.push(fn); },
  };
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-platform.js')),
    ...(await load('app-mobile.js')),
    currentChannel: null,
    _e2ePwPendingAction: null,
    _e2eResetPending: false,
    _e2ePwPrompt: 1,
    _e2ePwFirstKey: null,
  }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  app._bindAppChrome();
  const press = () => keydown.forEach((fn) => fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
  return { app, els, press };
}

test.afterEach(() => { for (const name of ['localStorage', 'window', 't', 'document']) delete global[name]; });

for (const [how, close] of [
  ['Escape', ({ press }) => press()],
  ['Back in the mobile app', ({ app }) => app._handleMobileBack()],
]) {
  test(`${how} on the encryption prompt works as Cancel and disarms a key reset`, async () => {
    const ctx = await setup();
    const { app, els } = ctx;
    app._e2ePwPendingAction = () => {};
    app._e2eResetPending = true;
    els['e2e-password-modal'].style.display = 'flex';
    close(ctx);
    assert.equal(els['e2e-password-modal'].style.display, 'none');
    assert.equal(app._e2ePwPendingAction, null);
    assert.equal(app._e2eResetPending, false);
  });
}

// The permission matrix answers modal-dismiss by coming back to ask about
// unsaved changes, and mobile Back, which takes the first open modal in page
// order, would then keep finding the matrix and never the question.
test('Back in the mobile app still only hides other modals', async () => {
  const { app, els } = await setup();
  const matrix = document.getElementById('perm-matrix-overlay');
  matrix.style.display = 'flex';
  matrix.addEventListener('modal-dismiss', () => { matrix.style.display = 'flex'; });
  document.querySelectorAll = () => [matrix, els['e2e-password-modal']];
  app._handleMobileBack();
  assert.equal(matrix.style.display, 'none');
});
