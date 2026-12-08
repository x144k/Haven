'use strict';
// Two Discord shortcuts. Shift+Escape marks everything read, from the
// message box and a message being edited too, through the same path and
// toast as Mark everything as read on the channel and DM menus. Ctrl or
// Cmd+G opens and closes the GIF picker of the box being typed in, wherever
// that box shows its GIF button.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

// The element a key was typed into, and the element it sits in.
const target = ({ id = '', tagName = 'BODY', inside = null } = {}) => ({ id, tagName, inside, value: '', classList: { contains: () => false } });
const messageBox = target({ id: 'message-input', tagName: 'TEXTAREA', inside: 'message-input-area' });
const threadBox = target({ id: 'thread-input', tagName: 'TEXTAREA', inside: 'thread-panel' });
const dmBox = target({ id: 'dm-pip-input', tagName: 'TEXTAREA', inside: 'dm-pip-panel' });
// The picker's search box, which takes the cursor while the picker is open.
const gifSearch = target({ id: 'gif-search-input', tagName: 'INPUT', inside: 'gif-picker' });

async function setup(state = {}) {
  const calls = [];
  const el = (id, on) => ({
    id, style: {}, value: '', classList: { toggle() {}, contains: () => false },
    addEventListener() {}, remove() {}, focus: () => calls.push(`focus ${id}`), getClientRects: () => (on ? [1] : []),
    contains: (node) => !!node && node.inside === id,
    // forum: a forum topic open across the chat column, over the message box.
    matches: (sel) => id === 'thread-panel' && sel === '.thread-panel-forum:not(.pip)' && !!state.forum,
  });
  // thread: a thread docked beside the channel, which plain Escape closes.
  // threadLocked: one that takes no replies, so its reply box is hidden.
  const threadOpen = !!(state.thread || state.forum);
  const els = {
    'thread-panel': el('thread-panel', threadOpen),
    'thread-gif-btn': el('thread-gif-btn', threadOpen && !state.threadLocked),
    'dm-pip-gif-btn': el('dm-pip-gif-btn', !!state.dm),
  };
  if (state.textOff) (els['gif-btn'] = el('gif-btn', true)).style.display = 'none';
  if (state.readOnly) (els['message-input-area'] = el('message-input-area', false)).style.display = 'none';
  // The two Mark everything as read items, on the channel and DM menus.
  const menuItems = [0, 1].map(() => ({ on: {}, addEventListener(type, fn) { this.on[type] = fn; } }));
  // What a message edit builds: its box, drag bar and Save and Cancel row.
  const created = [];
  const createElement = (tag) => {
    const n = { tagName: tag.toUpperCase(), style: {}, on: {}, scrollHeight: 20, setAttribute() {}, focus() {},
      addEventListener(type, fn) { this.on[type] = fn; }, querySelector: () => ({ addEventListener() {} }) };
    created.push(n);
    return n;
  };
  const capture = [];
  const bubble = [];
  global.localStorage = { getItem: () => null };
  global.window = {};
  global.t = (k) => k;
  global.document = {
    activeElement: state.focus || null,
    documentElement: { hasAttribute: (name) => name === 'data-no-gif' && !!state.noGif },
    getElementById: (id) => (els[id] ||= el(id, false)),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[data-action="mark-all-read"]' ? menuItems
      : state.thread && sel.split(', ').includes('#thread-panel') ? [els['thread-panel']] : []),
    addEventListener: (type, fn, capturing) => { if (type === 'keydown') (capturing === true ? capture : bubble).push(fn); },
    createElement,
  };
  const emits = [];
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-channel-context.js')),
    ...(await load('app-message-content.js')),
    ...(await load('app-autocomplete.js')),
    currentChannel: 'currentChannel' in state ? state.currentChannel : 'general',
    replyingTo: state.replying ? { id: 1 } : null,
    _recordingHotkeyFor: state.recording || null,
    // pickerFor: the box the GIF picker is open for.
    _gifTarget: state.pickerFor || null,
    channels: [{ code: 'general', unreadCount: 4 }, { code: 'dm-bob', unreadCount: 2 }],
    unreadCounts: { general: 4, 'dm-bob': 2 },
    forumUnread: { ideas: 1 },
    socket: { emit: (ev, data, cb) => { emits.push(ev); cb?.(state.ack || { ok: true, channels: 2 }); } },
    _showToast: (msg, type) => calls.push(`${type}: ${msg}`),
    _clearReply() { calls.push('reply'); this.replyingTo = null; },
    _jumpToLatest: () => calls.push('jump'),
    _closeThread: () => calls.push('thread'),
    _closeChannelCtxMenu: () => calls.push('close channel menu'),
    _closeDmCtxMenu: () => calls.push('close DM menu'),
    _toggleGifPicker: (where, anchor) => calls.push(`gif ${where} at ${anchor?.id}`),
  }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  app._bindAppChrome();
  app._initDmContextMenu();
  // The capture-phase Escape rules run first, then the global shortcuts.
  // Returns whether the key was kept from the browser.
  const press = (key, extra = {}) => {
    let prevented = false;
    const e = { key, target: target(), preventDefault: () => { prevented = true; }, ...extra };
    [...capture, ...bubble].forEach(fn => fn(e));
    return prevented;
  };
  // Opens a message for editing. Its box stops every key from going
  // further, so the shortcuts above never see a key typed there.
  const edit = () => {
    const classes = new Set();
    const content = { innerHTML: '<p>hello</p>', appendChild() {}, addEventListener() {} };
    const msg = { dataset: { rawContent: 'hello' }, querySelector: () => content,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) } };
    for (const id of ['mention-dropdown', 'emoji-dropdown']) els[id] = Object.assign(el(id, false), { style: { display: 'none' } });
    app._startEditMessage(msg, 7);
    const box = created.find(n => n.tagName === 'TEXTAREA');
    // Returns whether the key was kept from the browser.
    const type = (key, extra = {}) => {
      let prevented = false;
      box.on.keydown({ key, preventDefault: () => { prevented = true; }, stopPropagation() {}, ...extra });
      return prevented;
    };
    return { box, content, editing: () => classes.has('editing'), type };
  };
  return { app, calls, emits, menuItems, press, edit };
}

test.afterEach(() => {
  for (const name of ['localStorage', 'window', 't', 'document']) delete global[name];
});

const DONE = 'success: context_menu.channel.mark_all_read_done';

test('Shift+Escape marks everything read the way the menus do, says so, and is kept from the browser', async () => {
  const { app, calls, emits, press } = await setup();
  // Chrome on Windows and Linux opens its task manager on Shift+Escape.
  assert.equal(press('Escape', { shiftKey: true }), true);
  assert.deepEqual(emits, ['mark-all-read', 'mark-forum-read']);
  assert.deepEqual(app.unreadCounts, { general: 0, 'dm-bob': 0 });
  assert.deepEqual(app.channels.map(c => c.unreadCount), [0, 0]);
  assert.deepEqual(calls, [DONE]);
});

test('Shift+Escape typed in the message box still marks everything read', async () => {
  const { calls, emits, press } = await setup({ focus: messageBox });
  assert.equal(press('Escape', { shiftKey: true, target: messageBox }), true);
  assert.deepEqual(emits, ['mark-all-read', 'mark-forum-read']);
  assert.deepEqual(calls, [DONE]);
});

test('a refused mark shows the server\'s error and leaves the counts alone', async () => {
  const { app, calls, press } = await setup({ ack: { error: 'Could not mark everything read' } });
  press('Escape', { shiftKey: true });
  assert.deepEqual(app.unreadCounts, { general: 4, 'dm-bob': 2 });
  assert.deepEqual(calls, ['error: Could not mark everything read']);
});

// The capture-phase Escape rules return on Shift, so Shift+Escape does not
// also cancel the reply, jump to the newest message or close the thread.
test('Shift+Escape leaves the reply, the scroll position and a docked thread alone', async () => {
  let r = await setup({ replying: true });
  r.press('Escape', { shiftKey: true });
  assert.deepEqual(r.calls, [DONE]);
  r.press('Escape');
  assert.deepEqual(r.calls, [DONE, 'reply']);
  r.press('Escape');
  assert.deepEqual(r.calls, [DONE, 'reply', 'jump']);
  assert.deepEqual(r.emits, ['mark-all-read', 'mark-forum-read']);

  r = await setup({ thread: true });
  r.press('Escape', { shiftKey: true });
  assert.deepEqual(r.calls, [DONE]);
  r.press('Escape');
  assert.deepEqual(r.calls, [DONE, 'thread']);
});

test('Shift+Escape in a message being edited marks everything read and keeps the edit', async () => {
  const { calls, emits, edit } = await setup();
  const { box, content, editing, type } = edit();
  box.value = 'hello there';
  assert.equal(type('Escape', { shiftKey: true }), true);
  // Held down, it marks only once.
  assert.equal(type('Escape', { shiftKey: true, repeat: true }), true);
  assert.deepEqual(emits, ['mark-all-read', 'mark-forum-read']);
  assert.deepEqual(calls, [DONE]);
  assert.equal(editing(), true);
  assert.equal(box.value, 'hello there');
  // Plain Escape still cancels the edit and puts the message back.
  assert.equal(type('Escape'), true);
  assert.equal(editing(), false);
  assert.equal(content.innerHTML, '<p>hello</p>');
  assert.deepEqual(emits, ['mark-all-read', 'mark-forum-read']);
});

test('Shift+Escape in a message being edited still closes an open @mention or :emoji list', async () => {
  for (const id of ['mention-dropdown', 'emoji-dropdown']) {
    const { emits, edit } = await setup();
    const { editing, type } = edit();
    document.getElementById(id).style.display = 'block';
    assert.equal(type('Escape', { shiftKey: true }), true, id);
    assert.equal(document.getElementById(id).style.display, 'none', id);
    assert.equal(editing(), true, id);
    assert.deepEqual(emits, ['mark-all-read', 'mark-forum-read'], id);
  }
});

test('plain Escape marks nothing, nor Shift+Escape with Ctrl, Alt or Cmd, held down, in IME composition or for a soundboard hotkey', async () => {
  // Held down, the key stays away from the browser but marks only once.
  for (const [extra, kept] of [[{}, false], [{ ctrlKey: true }, false], [{ altKey: true }, false], [{ metaKey: true }, false],
    [{ repeat: true }, true], [{ isComposing: true }, false]]) {
    const { emits, press } = await setup();
    assert.equal(press('Escape', { shiftKey: !!Object.keys(extra).length, ...extra }), kept, JSON.stringify(extra));
    assert.deepEqual(emits, [], JSON.stringify(extra));
  }
  // The soundboard's recorder takes the key itself.
  const { emits, press } = await setup({ recording: 'airhorn' });
  assert.equal(press('Escape', { shiftKey: true }), false);
  assert.deepEqual(emits, []);
});

test('the menus\' Mark everything as read closes the menu and takes the same path', async () => {
  for (const i of [0, 1]) {
    const { calls, emits, menuItems } = await setup();
    menuItems[i].on.click();
    assert.deepEqual(emits, ['mark-all-read', 'mark-forum-read']);
    assert.deepEqual(calls, ['close channel menu', 'close DM menu', DONE]);
  }
});

test('Ctrl+G and Cmd+G toggle the GIF picker for the message box', async () => {
  const { calls, press } = await setup({ focus: messageBox });
  assert.equal(press('g', { ctrlKey: true, code: 'KeyG', target: messageBox }), true);
  assert.equal(press('g', { metaKey: true, code: 'KeyG' }), true);
  // A non-Latin layout goes by the key's position, as the other shortcuts do.
  assert.equal(press('п', { ctrlKey: true, code: 'KeyG' }), true);
  assert.deepEqual(calls, Array(3).fill('gif main at gif-btn'));
});

test('a held Ctrl+G toggles the picker once and keeps the repeats from the browser', async () => {
  const { calls, press } = await setup();
  // A repeat alone, from a key held since before the page had the cursor.
  assert.equal(press('g', { ctrlKey: true, code: 'KeyG', repeat: true }), true);
  assert.deepEqual(calls, []);
  assert.equal(press('g', { ctrlKey: true, code: 'KeyG' }), true);
  for (let i = 0; i < 5; i++) assert.equal(press('g', { ctrlKey: true, code: 'KeyG', repeat: true }), true);
  assert.deepEqual(calls, ['gif main at gif-btn']);
});

// A GIF from the message box's picker is sent to the channel, so one meant
// for a thread or a DM must never come from it.
test('Ctrl+G opens the picker of the thread or DM window being typed in', async () => {
  for (const [state, expected] of [
    [{ thread: true, focus: threadBox }, 'gif thread at thread-gif-btn'],
    [{ dm: true, focus: dmBox }, 'gif dmpip at dm-pip-gif-btn'],
    // The DM window can be open with no channel showing.
    [{ dm: true, focus: dmBox, currentChannel: null }, 'gif dmpip at dm-pip-gif-btn'],
    // The DM window floats over an open thread.
    [{ dm: true, forum: true, focus: dmBox }, 'gif dmpip at dm-pip-gif-btn'],
  ]) {
    const { calls, press } = await setup(state);
    assert.equal(press('g', { ctrlKey: true, code: 'KeyG', target: state.focus }), true, JSON.stringify(state));
    assert.deepEqual(calls, [expected], JSON.stringify(state));
  }
});

test('a forum topic over the message box takes Ctrl+G for its own reply box, or leaves it alone', async () => {
  let r = await setup({ forum: true });
  assert.equal(r.press('g', { ctrlKey: true, code: 'KeyG' }), true);
  assert.deepEqual(r.calls, ['gif thread at thread-gif-btn']);
  // A closed topic has no reply box, and the message box's picker would
  // open out of sight beneath the topic.
  r = await setup({ forum: true, threadLocked: true });
  assert.equal(r.press('g', { ctrlKey: true, code: 'KeyG' }), false);
  assert.deepEqual(r.calls, []);
});

// Closing the picker takes the cursor from it, and typing with the cursor
// nowhere goes to the message box.
test('Ctrl+G in the open picker closes it and puts the cursor back in the box it was opened for', async () => {
  for (const [state, expected] of [
    [{ pickerFor: 'main' }, ['gif main at gif-btn', 'focus message-input']],
    [{ pickerFor: 'thread', thread: true }, ['gif thread at thread-gif-btn', 'focus thread-input']],
    [{ pickerFor: 'dmpip', dm: true }, ['gif dmpip at dm-pip-gif-btn', 'focus dm-pip-input']],
  ]) {
    const { calls, press } = await setup({ ...state, focus: gifSearch });
    assert.equal(press('g', { ctrlKey: true, code: 'KeyG', target: gifSearch }), true, JSON.stringify(state));
    assert.deepEqual(calls, expected, JSON.stringify(state));
  }
});

test('Ctrl+G is left to the browser with Shift or Alt, without GIF search, and where the box being typed in shows no GIF button', async () => {
  for (const [state, extra] of [
    [{ currentChannel: null }, {}],
    [{ noGif: true }, {}],
    [{ noGif: true, thread: true, focus: threadBox }, {}],
    [{ noGif: true, dm: true, focus: dmBox }, {}],
    [{ thread: true, threadLocked: true, focus: threadBox }, {}],
    [{ textOff: true }, {}],
    [{ readOnly: true }, {}],
    [{}, { shiftKey: true }],
    [{}, { altKey: true }],
  ]) {
    const { calls, press } = await setup(state);
    assert.equal(press('g', { ctrlKey: true, code: 'KeyG', ...extra }), false, JSON.stringify([state, extra]));
    assert.deepEqual(calls, [], JSON.stringify([state, extra]));
  }
});
