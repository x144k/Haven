'use strict';
// Back in the mobile app hides the modal on top and sends it modal-dismiss.
// Dialogs that never listened for it stayed half open. The self-destruct
// question kept its key listener, so the next Enter anywhere answered it and
// sent the message on a timer (the ✕ added to every modal did the same); the
// channel type picker applied the type it was backed out of on the next
// Enter; the extension update warning and the admin password check left
// their callers waiting, and Escape did the same to the password check.
//
//   node --test test/dialogBackDismiss.client.test.js
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

async function setup() {
  const body = [];
  const all = {};
  const el = (id) => {
    const on = {};
    const kids = {};
    const node = {
      id, on, style: {}, value: '', textContent: '', className: '', innerHTML: '', dataset: {}, children: [],
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      addEventListener: (type, fn) => { (on[type] ||= []).push(fn); },
      removeEventListener: (type, fn) => { on[type] = (on[type] || []).filter((f) => f !== fn); },
      dispatchEvent: (ev) => {
        const e = { type: ev.type, target: node, currentTarget: node, stopPropagation() {} };
        [...(on[ev.type] || [])].forEach((fn) => fn(e));
        return true;
      },
      querySelector: (sel) => (kids[sel] ||= el(sel)),
      querySelectorAll: (sel) => all[sel] || [],
      appendChild: (n) => { node.children.push(n); },
      setAttribute() {},
      focus() {},
      remove() { if (body.includes(node)) body.splice(body.indexOf(node), 1); },
      getClientRects: () => [],
    };
    return node;
  };
  const els = {};
  // Document key listeners by phase: capture ones run first, and
  // stopPropagation there keeps the key from the bubble ones.
  const keydown = { capture: [], bubble: [] };
  const phase = (opts) => (opts === true || opts?.capture ? keydown.capture : keydown.bubble);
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
      ? [els['self-destruct-modal'], ...body.filter((n) => n.className === 'modal-overlay')]
      : all[sel] || []),
    addEventListener: (type, fn, opts) => { if (type === 'keydown') phase(opts).push(fn); },
    removeEventListener: (type, fn, opts) => {
      const list = phase(opts);
      if (type === 'keydown' && list.includes(fn)) list.splice(list.indexOf(fn), 1);
    },
  };
  els['self-destruct-modal'] = el('self-destruct-modal');
  els['self-destruct-modal'].style.display = 'none';
  const sent = [];
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-media.js')),
    ...(await load('app-mobile.js')),
    ...(await load('app-composer.js')),
    ...(await load('app-channel-types.js')),
    ...(await load('app-extension-updates.js')),
    ...(await load('app-admin-reauth.js')),
    user: null,
    currentChannel: null,
    channels: [],
    channelTypes: [],
    socket: { on() {}, emit: (event, data) => sent.push({ event, data }) },
    _selfDestructUnit: 'minutes',
    _retentionNotice: async () => '',
  }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  app._bindAppChrome();
  // A key pressed with the focus in the message box.
  const press = (key) => {
    let stopped = false;
    const ev = {
      key, defaultPrevented: false,
      preventDefault() { ev.defaultPrevented = true; },
      stopPropagation() { stopped = true; },
    };
    [...keydown.capture].forEach((fn) => fn(ev));
    if (!stopped) [...keydown.bubble].forEach((fn) => fn(ev));
    return ev;
  };
  const listening = () => keydown.capture.length + keydown.bubble.length;
  return { app, els, body, all, el, sent, press, listening };
}

const waiting = Symbol('waiting');
const settle = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 20, waiting))]);

test.afterEach(() => {
  for (const name of ['localStorage', 'window', 't', 'getComputedStyle', 'document']) delete global[name];
});

test('Back in the mobile app answers the self-destruct question as Cancel', async () => {
  const { app, els, press, listening } = await setup();
  const before = listening();
  const answer = app._askSelfDestruct();
  els['sd-amount'].value = '5';
  app._handleMobileBack();
  assert.equal(els['self-destruct-modal'].style.display, 'none');
  assert.equal(press('Enter').defaultPrevented, false, 'Enter is the message box\'s again');
  assert.equal(await settle(answer), null);
  assert.equal(listening(), before);
});

// _setupModalExpand gives every modal in the page a ✕ of its own, drawn over
// this dialog's. It hides the dialog the way Back does, on any device.
test('the ✕ added to every modal answers the self-destruct question as Cancel', async () => {
  const { app, els, all, el, press } = await setup();
  const modal = els['self-destruct-modal'];
  const box = el('');
  box.querySelector = () => null;
  box.closest = (sel) => (sel === '.modal-overlay' ? modal : null);
  all['.modal'] = [box];
  app._setupModalExpand();
  const answer = app._askSelfDestruct();
  els['sd-amount'].value = '5';
  const [, closeBtn] = box.children[0].children;
  closeBtn.dispatchEvent({ type: 'click' });
  assert.equal(modal.style.display, 'none');
  assert.equal(press('Enter').defaultPrevented, false);
  assert.equal(await settle(answer), null);
});

// The dialog is in the page for good, so each ask has to take its own
// listeners off again.
test('the self-destruct question asks afresh after Back', async () => {
  const { app, els, press } = await setup();
  const modal = els['self-destruct-modal'];
  const first = app._askSelfDestruct();
  app._handleMobileBack();
  assert.equal(await settle(first), null);
  const second = app._askSelfDestruct();
  assert.equal(modal.style.display, 'flex');
  els['sd-amount'].value = '5';
  press('Enter');
  assert.equal(await settle(second), 5 * 60 * 1000);
  assert.deepEqual(modal.on['modal-dismiss'], []);
  assert.deepEqual(modal.on.click, []);
});

test('Back in the mobile app closes the channel type picker without applying it', async () => {
  const { app, body, all, el, sent, press } = await setup();
  const hangout = el('');
  hangout.dataset.id = '3';
  all['.ct-option'] = [hangout];
  app.channels = [{ code: 'abc', name: 'general', type_id: null }];
  app.channelTypes = [{ id: 3, name: 'Hangout', icon: '🎉', functions: {} }];
  app._openChannelTypePicker('abc');
  hangout.dispatchEvent({ type: 'click' });
  app._handleMobileBack();
  press('Enter');
  assert.deepEqual(sent, []);
  assert.deepEqual(body, []);
});

// The global Escape handler hides the picker and sends modal-dismiss before
// the picker's own Escape listener runs; both close it, and only once.
test('Escape still closes the channel type picker without applying it', async () => {
  const { app, body, all, el, sent, press, listening } = await setup();
  const before = listening();
  const hangout = el('');
  hangout.dataset.id = '3';
  all['.ct-option'] = [hangout];
  app.channels = [{ code: 'abc', name: 'general', type_id: null }];
  app.channelTypes = [{ id: 3, name: 'Hangout', icon: '🎉', functions: {} }];
  app._openChannelTypePicker('abc');
  hangout.dispatchEvent({ type: 'click' });
  press('Escape');
  press('Enter');
  assert.deepEqual(sent, []);
  assert.deepEqual(body, []);
  assert.equal(listening(), before);
});

for (const [how, close] of [
  ['Back in the mobile app', ({ app }) => app._handleMobileBack()],
  ['Escape', ({ press }) => press('Escape')],
]) {
  test(`${how} answers the extension update warning as Cancel`, async () => {
    const ctx = await setup();
    const answer = ctx.app._showExtensionUpdateConfirm('title', 'notes', 'warning', 'Update');
    close(ctx);
    assert.equal(await settle(answer), false);
    assert.deepEqual(ctx.body, []);
  });

  test(`${how} answers the admin password check as Cancel`, async () => {
    const ctx = await setup();
    const answer = ctx.app._askAdminReauth();
    close(ctx);
    assert.equal(await settle(answer), null);
    assert.deepEqual(ctx.body, []);
  });
}
