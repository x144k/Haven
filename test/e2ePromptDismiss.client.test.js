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
  const body = [];
  const el = (id) => {
    const on = {};
    const kids = {};
    const node = {
      id, style: {}, value: '', textContent: '', className: '', innerHTML: '',
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      addEventListener: (type, fn) => { (on[type] ||= []).push(fn); },
      dispatchEvent: (ev) => {
        (on[ev.type] || []).forEach((fn) => fn({ type: ev.type, target: node, currentTarget: node }));
        return true;
      },
      querySelector: (sel) => (kids[sel] ||= el(sel)),
      appendChild() {},
      focus() {},
      select() {},
      remove() { if (body.includes(node)) body.splice(body.indexOf(node), 1); },
      getClientRects: () => [],
    };
    return node;
  };
  const els = {};
  const keydown = [];
  // The modals these tests open, in page order (app.html).
  const page = ['admin-action-modal', 'settings-modal', 'perm-matrix-overlay', 'all-members-modal',
    'e2e-password-modal'];
  global.localStorage = { getItem: () => null, setItem() {} };
  global.window = {};
  global.t = (k) => k;
  // .modal-overlay's z-index in the stylesheet; the dialogs set their own.
  global.getComputedStyle = (n) => ({ zIndex: n.style.zIndex || '100001' });
  global.document = {
    body: { appendChild: (n) => { body.push(n); } },
    createElement: () => el(''),
    getElementById: (id) => (els[id] ||= el(id)),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.modal-overlay'
      ? [...page.map((id) => els[id]), ...body.filter((n) => n.className === 'modal-overlay')]
      : []),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture !== true) keydown.push(fn); },
    removeEventListener: (type, fn) => { if (keydown.includes(fn)) keydown.splice(keydown.indexOf(fn), 1); },
  };
  for (const id of page) els[id] = el(id);
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-platform.js')),
    ...(await load('app-mobile.js')),
    ...(await load('app-utilities.js')),
    ...(await load('app-perm-matrix.js')),
    ...(await load('app-perm-draft.js')),
    currentChannel: null,
    socket: { on() {} },
    _e2ePwPendingAction: null,
    _e2eResetPending: false,
    _e2ePwPrompt: 1,
    _e2ePwFirstKey: null,
    _permCloseAsking: false,
    _permSaving: false,
  }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  app._bindAppChrome();
  app._initPermMatrix();
  const press = () => [...keydown].forEach((fn) => fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} }));
  return { app, els, body, press };
}

test.afterEach(() => {
  for (const name of ['localStorage', 'window', 't', 'getComputedStyle', 'document']) delete global[name];
});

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

// Back in the mobile app took the first open modal in page order and only
// hid it. With the permission matrix open from Settings it closed Settings
// underneath, and no modal heard modal-dismiss, so Edit Profile kept an
// avatar not yet saved and the matrix closed with changes waiting for Save
// without asking.
test('Back in the mobile app closes the modal on top and sends it modal-dismiss', async () => {
  const { app, els } = await setup();
  const dismissed = [];
  for (const id of ['settings-modal', 'perm-matrix-overlay']) {
    els[id].style.display = 'flex';
    els[id].addEventListener('modal-dismiss', () => dismissed.push(id));
  }
  app._handleMobileBack();
  assert.equal(els['perm-matrix-overlay'].style.display, 'none');
  assert.equal(els['settings-modal'].style.display, 'flex');
  assert.deepEqual(dismissed, ['perm-matrix-overlay']);
});

// Ban and Delete in All Members open the moderation dialog over it. The
// dialog comes earlier in the page but is raised above the other modals.
test('Back in the mobile app closes a raised modal before a later one in the page', async () => {
  const { app, els } = await setup();
  const dismissed = [];
  for (const id of ['admin-action-modal', 'all-members-modal']) {
    els[id].style.display = 'flex';
    els[id].addEventListener('modal-dismiss', () => dismissed.push(id));
  }
  els['admin-action-modal'].style.zIndex = '100002';
  app._handleMobileBack();
  assert.equal(els['admin-action-modal'].style.display, 'none');
  assert.equal(els['all-members-modal'].style.display, 'flex');
  assert.deepEqual(dismissed, ['admin-action-modal']);
});

// The matrix answers modal-dismiss by coming back and asking. Its question
// is on top for the next Back, which answers it as Cancel, so Back never
// keeps finding the matrix.
test('Back in the mobile app on the permission matrix with changes waiting asks, then cancels', async () => {
  const { app, els, body } = await setup();
  els['settings-modal'].style.display = 'flex';
  els['perm-matrix-overlay'].style.display = 'flex';
  app._permDraft().autoRole = 2;

  app._handleMobileBack();
  assert.equal(els['perm-matrix-overlay'].style.display, 'flex');
  assert.equal(els['settings-modal'].style.display, 'flex');
  assert.equal(body.length, 1, 'the unsaved-changes question is open');

  app._handleMobileBack();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(body, []);
  assert.equal(app._permCloseAsking, false);
  assert.equal(els['perm-matrix-overlay'].style.display, 'flex');
  assert.equal(app._permDraftCount(), 1);

  app._handleMobileBack();
  assert.equal(body.length, 1, 'the next Back asks again');
});

for (const [name, open, cancel] of [
  ['confirm', (app) => app._showConfirmModal('title', ''), false],
  ['choice', (app) => app._askChoice('title', '', [{ id: 'ok', label: 'OK' }]), null],
  ['prompt', (app) => app._showPromptModal('title', ''), null],
]) {
  test(`Back in the mobile app answers the ${name} dialog as Cancel`, async () => {
    const { app, body } = await setup();
    const answer = open(app);
    app._handleMobileBack();
    const waiting = Symbol('waiting');
    assert.equal(await Promise.race([answer, new Promise((r) => setTimeout(r, 20, waiting))]), cancel);
    assert.deepEqual(body, []);
  });
}

// The prompt dialog listens for Escape only in its own box; from anywhere
// else, Escape hid it and left the caller waiting.
test('Escape answers the prompt dialog as Cancel with focus outside its box', async () => {
  const { app, body, press } = await setup();
  const answer = app._showPromptModal('title', '');
  press();
  const waiting = Symbol('waiting');
  assert.equal(await Promise.race([answer, new Promise((r) => setTimeout(r, 20, waiting))]), null);
  assert.deepEqual(body, []);
});
