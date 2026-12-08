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
      id, style: {}, value: '', textContent: '', className: '', innerHTML: '', attrs: {}, dataset: {},
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      setAttribute: (k, v) => { node.attrs[k] = String(v); },
      addEventListener: (type, fn) => { (on[type] ||= []).push(fn); },
      dispatchEvent: (ev) => {
        (on[ev.type] || []).forEach((fn) => fn({
          type: ev.type, target: node, currentTarget: node, preventDefault() {}, stopPropagation() {},
        }));
        return true;
      },
      click: () => node.dispatchEvent({ type: 'click' }),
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
  const posted = [];
  // The modals these tests open, in page order (app.html).
  const page = ['admin-action-modal', 'settings-modal', 'perm-matrix-overlay', 'all-members-modal',
    'e2e-password-modal'];
  global.localStorage = { getItem: () => null, setItem() {} };
  global.window = { parent: { postMessage: (msg) => posted.push(msg) } };
  global.t = (k) => k;
  // .modal-overlay's z-index in the stylesheet; the dialogs set their own.
  // The display is the inline one.
  global.getComputedStyle = (n) => ({ zIndex: n.style.zIndex || '100001', display: n.style.display });
  global.document = {
    body: { appendChild: (n) => { body.push(n); } },
    createElement: () => el(''),
    getElementById: (id) => (els[id] ||= el(id)),
    // What the code added to the page, by id or class, and the menus that
    // app.html always has.
    querySelector: (sel) => body.find((n) => sel === '#' + n.id || sel === '.' + n.className) ||
      (['#channel-ctx-menu', '#dm-ctx-menu', '#dm-sort-menu'].includes(sel) ? els[sel.slice(1)] : null),
    querySelectorAll: (sel) => (sel === '.modal-overlay'
      ? [...page.map((id) => els[id]), ...body.filter((n) => n.className === 'modal-overlay')]
      : []),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture !== true) keydown.push(fn); },
    removeEventListener: (type, fn) => { if (keydown.includes(fn)) keydown.splice(keydown.indexOf(fn), 1); },
  };
  for (const id of page) els[id] = el(id);
  // What Back checks besides the modals, hidden as app.html starts them.
  for (const id of ['search-container', 'theme-popup', 'voice-settings-panel', 'gif-picker', 'emoji-picker',
    'channel-ctx-menu', 'dm-ctx-menu', 'dm-sort-menu', 'image-lightbox', 'thread-panel']) {
    els[id] = el(id);
    els[id].style.display = 'none';
  }
  // No reply in the thread is being edited.
  els['thread-panel'].querySelector = () => null;
  // A menu, the quick switcher or a tool modal, which the code adds to the
  // page while open.
  const add = (id, className = '') => {
    const n = el(id);
    n.className = className;
    if (id) els[id] = n;
    body.push(n);
    return n;
  };
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-platform.js')),
    ...(await load('app-mobile.js')),
    ...(await load('app-utilities.js')),
    ...(await load('app-perm-matrix.js')),
    ...(await load('app-perm-draft.js')),
    ...(await load('app-gif-picker.js')),
    ...(await load('app-emoji-picker.js')),
    ...(await load('app-channel-context.js')),
    ...(await load('app-context.js')),
    ...(await load('app-message-tools.js')),
    ...(await load('app-message-content.js')),
    ...(await load('app-search.js')),
    ...(await load('app-media.js')),
    ...(await load('app-users.js')),
    ...(await load('app-threads.js')),
    ...(await load('app-thread-dock.js')),
    _isMobileApp: true,
    currentChannel: null,
    socket: { on() {} },
    _ctxMenuEl: els['channel-ctx-menu'],
    _dmCtxMenuEl: els['dm-ctx-menu'],
    _msgCtxCloser: null,
    _searchCtxCloser: null,
    _voiceUserMenuHandler: null,
    _lightboxSeq: 0,
    _lightboxBlobUrl: null,
    _activeThreadParent: null,
    _moveSourceThread: null,
    _forumBlogThread: null,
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
  return { app, els, body, press, posted, add };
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

// Back in the mobile app looked for an 'open' class on the voice settings,
// a #gif-panel and an <emoji-picker> tag, none of which the page has. With
// one of them open and nothing above it, Back left it open and told the
// shell that nothing was left to close.
for (const [name, id] of [
  ['GIF picker', 'gif-picker'],
  ['emoji picker', 'emoji-picker'],
]) {
  test(`Back in the mobile app closes the ${name}`, async () => {
    const { app, els, posted } = await setup();
    els[id].style.display = 'flex';
    app._handleMobileBack();
    assert.equal(els[id].style.display, 'none');
    assert.deepEqual(posted, []);
    app._handleMobileBack();
    assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
  });
}

// On a phone the voice settings are in the right drawer. Back closed the
// drawer and left them open in it.
test('Back in the mobile app closes the voice settings, then their drawer', async () => {
  const { app, els, posted } = await setup();
  window.innerWidth = 390;
  const open = new Set(['mobile-right-open']);
  document.getElementById('app-body').classList = {
    contains: (c) => open.has(c),
    remove: (...c) => c.forEach((n) => open.delete(n)),
  };
  els['voice-settings-panel'].style.display = '';
  app._handleMobileBack();
  assert.equal(els['voice-settings-panel'].style.display, 'none');
  assert.deepEqual([...open], ['mobile-right-open']);
  app._handleMobileBack();
  assert.deepEqual([...open], []);
  assert.deepEqual(posted, []);
  app._handleMobileBack();
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

// The drawer's ✕, a tap beside it or a swipe closes it and leaves the voice
// settings open in it, out of sight.
test('Back in the mobile app passes over the voice settings in a closed drawer', async () => {
  const { app, els, posted } = await setup();
  window.innerWidth = 390;
  els['voice-settings-panel'].style.display = '';
  app._handleMobileBack();
  assert.equal(els['voice-settings-panel'].style.display, '');
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

// Wider than 900px the right sidebar is in the page, not in a drawer.
test('Back in the mobile app turns off the voice settings button with its panel', async () => {
  const { app, els, posted } = await setup();
  window.innerWidth = 1280;
  const lit = new Set(['active']);
  document.getElementById('voice-settings-toggle').classList = { remove: (c) => lit.delete(c) };
  els['voice-settings-panel'].style.display = '';
  app._handleMobileBack();
  assert.equal(els['voice-settings-panel'].style.display, 'none');
  assert.deepEqual([...lit], []);
  assert.deepEqual(posted, []);
});

// Opened from a thread or the DM pop-out, either picker moves to the page
// itself while open, and its own close puts it back.
test('Back in the mobile app puts the GIF picker back where it came from', async () => {
  const { app, els } = await setup();
  const picker = els['gif-picker'];
  const floating = new Set(['gif-picker-floating']);
  const home = [];
  picker.classList = { contains: (c) => floating.has(c), remove: (c) => floating.delete(c) };
  picker.style.display = 'flex';
  app._gifPickerHome = { parent: { insertBefore: (n) => home.push(n) }, next: null };
  app._handleMobileBack();
  assert.equal(picker.style.display, 'none');
  assert.deepEqual(home, [picker]);
  assert.equal(app._gifPickerHome, null);
});

test('Back in the mobile app puts the emoji picker back where it came from', async () => {
  const { app, els } = await setup();
  const picker = els['emoji-picker'];
  const home = [];
  picker.style = { display: 'flex', removeProperty() {} };
  picker._havenOrigParent = { appendChild: (n) => home.push(n) };
  app._handleMobileBack();
  assert.equal(picker.style.display, 'none');
  assert.deepEqual(home, [picker]);
  assert.equal(picker._havenOrigParent, null);
});

// Back in the mobile app checked neither the quick switcher nor any context
// menu. With one open and nothing under it, Back told the shell that nothing
// was left to close. These are added to the page while open.
for (const [name, id, className] of [
  ['quick switcher', 'quick-switcher-overlay', ''],
  ['member menu', 'user-context-menu', 'user-context-menu'],
  ['message menu', 'message-context-menu', 'channel-ctx-menu'],
  ['search result menu', 'search-context-menu', 'channel-ctx-menu'],
  ['picture menu', 'image-context-menu', 'image-context-menu'],
  ['voice member menu', '', 'voice-user-menu'],
  ['server menu', 'server-mute-menu', 'channel-ctx-menu'],
]) {
  test(`Back in the mobile app closes the ${name}`, async () => {
    const { app, body, add, posted } = await setup();
    const menu = add(id, className);
    app._handleMobileBack();
    assert.ok(!body.includes(menu));
    assert.deepEqual(posted, []);
    app._handleMobileBack();
    assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
  });
}

// These are in app.html and shown with an inline display.
test('Back in the mobile app closes the channel menu and its Channel Functions panel', async () => {
  const { app, els, posted } = await setup();
  els['channel-ctx-menu'].style.display = 'block';
  document.getElementById('channel-functions-panel').style.display = 'block';
  app._handleMobileBack();
  assert.equal(els['channel-ctx-menu'].style.display, 'none');
  assert.equal(els['channel-functions-panel'].style.display, 'none');
  assert.deepEqual(posted, []);
  app._handleMobileBack();
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

test('Back in the mobile app closes the DM menu', async () => {
  const { app, els, posted } = await setup();
  els['dm-ctx-menu'].style.display = 'block';
  app._handleMobileBack();
  assert.equal(els['dm-ctx-menu'].style.display, 'none');
  assert.deepEqual(posted, []);
});

test('Back in the mobile app closes the DM sort menu and marks its button closed', async () => {
  const { app, els, posted } = await setup();
  els['dm-sort-menu'].style.display = 'block';
  document.getElementById('dm-sort-btn').setAttribute('aria-expanded', 'true');
  app._handleMobileBack();
  assert.equal(els['dm-sort-menu'].style.display, 'none');
  assert.equal(els['dm-sort-btn'].attrs['aria-expanded'], 'false');
  assert.deepEqual(posted, []);
});

// A long press on a picture in the viewer opens its menu over it.
test('Back in the mobile app closes the picture menu, then the picture viewer', async () => {
  const { app, els, body, add, posted } = await setup();
  els['image-lightbox'].style.display = 'flex';
  const menu = add('image-context-menu', 'image-context-menu');
  app._handleMobileBack();
  assert.ok(!body.includes(menu));
  assert.equal(els['image-lightbox'].style.display, 'flex');
  app._handleMobileBack();
  assert.equal(els['image-lightbox'].style.display, 'none');
  assert.deepEqual(posted, []);
  app._handleMobileBack();
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

// The viewer sits above the modals, the media gallery among them, which open
// it. Back closed the modal under it and left the picture on screen.
test('Back in the mobile app closes the picture viewer before the modal under it', async () => {
  const { app, els } = await setup();
  const dismissed = [];
  els['all-members-modal'].style.display = 'flex';
  els['all-members-modal'].addEventListener('modal-dismiss', () => dismissed.push('all-members-modal'));
  els['image-lightbox'].style.display = 'flex';
  app._handleMobileBack();
  assert.equal(els['image-lightbox'].style.display, 'none');
  assert.equal(els['all-members-modal'].style.display, 'flex');
  assert.deepEqual(dismissed, []);
  app._handleMobileBack();
  assert.equal(els['all-members-modal'].style.display, 'none');
});

// The channel menu and the menus styled like it sit under the modals. A
// Channel Functions row such as Role Gate opens a modal over the channel
// menu and leaves the menu open.
test('Back in the mobile app closes a modal before the channel menu under it', async () => {
  const { app, els, add, posted } = await setup();
  els['channel-ctx-menu'].style.display = 'block';
  const modal = add('', 'modal-overlay');
  modal.style.display = 'flex';
  app._handleMobileBack();
  assert.equal(modal.style.display, 'none');
  assert.equal(els['channel-ctx-menu'].style.display, 'block');
  app._handleMobileBack();
  assert.equal(els['channel-ctx-menu'].style.display, 'none');
  assert.deepEqual(posted, []);
});

// On a phone the drawers cover an open thread, and a picker opened from the
// thread floats over it. Back closed those and then told the shell nothing
// was left, with the thread still open.
test('Back in the mobile app closes a drawer and a picker over a thread, then the thread', async () => {
  const { app, els, posted } = await setup();
  window.innerWidth = 390;
  const open = new Set(['mobile-sidebar-open']);
  document.getElementById('app-body').classList = {
    contains: (c) => open.has(c),
    remove: (...c) => c.forEach((n) => open.delete(n)),
  };
  els['gif-picker'].style.display = 'flex';
  els['thread-panel'].style.display = 'flex';
  document.getElementById('thread-input').value = 'half a reply';
  app._activeThreadParent = 42;
  app._handleMobileBack();
  assert.deepEqual([...open], []);
  app._handleMobileBack();
  assert.equal(els['gif-picker'].style.display, 'none');
  assert.equal(els['thread-panel'].style.display, 'flex');
  app._handleMobileBack();
  assert.equal(els['thread-panel'].style.display, 'none');
  assert.equal(app._activeThreadParent, null);
  assert.equal(els['thread-input'].value, 'half a reply');
  assert.deepEqual(posted, []);
  app._handleMobileBack();
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

// Editing a reply puts an edit box with Save and Cancel in place of its
// text. Back closed the thread, which empties its replies, and the edit
// went with neither. Escape in the box cancels the edit and leaves the
// thread for the next press.
test('Back in the mobile app cancels a reply being edited in a thread, then closes the thread', async () => {
  const { app, els, posted } = await setup();
  els['thread-panel'].style.display = 'flex';
  app._activeThreadParent = 42;
  const marks = new Set();
  const text = document.createElement('div');
  text.innerHTML = 'my reply';
  const reply = {
    dataset: { rawContent: 'my reply' },
    classList: { contains: (c) => marks.has(c), add: (c) => marks.add(c), remove: (c) => marks.delete(c) },
    querySelector: () => text,
  };
  // The edit box and its buttons, in the thread while they are in the reply.
  const box = [];
  text.appendChild = (n) => box.push(n);
  els['thread-panel'].querySelector = (sel) => (marks.has('editing')
    ? box.find((n) => n.className === 'edit-actions').querySelector(sel)
    : null);
  app._startEditMessage(reply, 7);
  assert.equal(text.innerHTML, '');

  app._handleMobileBack();
  assert.equal(text.innerHTML, 'my reply');
  assert.ok(!marks.has('editing'));
  assert.equal(app._activeEditTextarea, null);
  assert.equal(els['thread-panel'].style.display, 'flex');
  assert.equal(app._activeThreadParent, 42);
  app._handleMobileBack();
  assert.equal(els['thread-panel'].style.display, 'none');
  assert.deepEqual(posted, []);
  app._handleMobileBack();
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

// Wider than 900px the right sidebar's collapse button hides the sidebar,
// voice settings included, and leaves them open in it. Back spent a press
// hiding them again.
test('Back in the mobile app passes over the voice settings in a collapsed right sidebar', async () => {
  const { app, els, posted } = await setup();
  window.innerWidth = 1280;
  document.getElementById('right-sidebar').classList = { contains: (c) => c === 'collapsed' };
  els['voice-settings-panel'].style.display = '';
  app._handleMobileBack();
  assert.equal(els['voice-settings-panel'].style.display, '');
  assert.deepEqual(posted, [{ type: 'haven:back-exhausted' }]);
});

// Wider than 900px a thread in the side panel sits over the member list,
// voice settings included. Back hid the voice settings out of sight, then
// told the shell nothing was left, with the thread still open.
test('Back in the mobile app closes a thread in the side panel before the voice settings under it', async () => {
  const { app, els, posted } = await setup();
  window.innerWidth = 1280;
  els['voice-settings-panel'].style.display = '';
  els['thread-panel'].style.display = 'flex';
  app._handleMobileBack();
  assert.equal(els['thread-panel'].style.display, 'none');
  assert.equal(els['voice-settings-panel'].style.display, '');
  app._handleMobileBack();
  assert.equal(els['voice-settings-panel'].style.display, 'none');
  assert.deepEqual(posted, []);
});

// A forum topic opened full width covers the chat column only, so the voice
// settings beside it go first.
test('Back in the mobile app closes the voice settings beside a full-width forum topic first', async () => {
  const { app, els } = await setup();
  window.innerWidth = 1280;
  els['voice-settings-panel'].style.display = '';
  els['thread-panel'].style.display = 'flex';
  els['thread-panel'].classList = { contains: (c) => c === 'thread-panel-forum' };
  app._handleMobileBack();
  assert.equal(els['voice-settings-panel'].style.display, 'none');
  assert.equal(els['thread-panel'].style.display, 'flex');
});
