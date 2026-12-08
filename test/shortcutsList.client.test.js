'use strict';
// The keyboard shortcuts list. Ctrl or Cmd+/ and its button in Settings open
// it, and Escape and a click outside close it, leaving Settings open. It
// opens in front of the picture viewer, and closes the quick switcher. It
// takes the focus while open and gives it back. Its rows name the keys of
// the device (Cmd and Option on a Mac) in the member's language, leave out
// keys that do nothing for this member, and each row's keys, pressed where
// the row says, do what the row says.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const modules = path.join(root, 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;
const source = (file) => fs.readFileSync(path.join(modules, file), 'utf8');
const en = JSON.parse(fs.readFileSync(path.join(root, 'public', 'locales', 'en.json'), 'utf8'));
// The English text, as the page shows it; a key missing from en.json shows as itself.
const english = (key) => { const v = key.split('.').reduce((o, k) => o?.[k], en); return typeof v === 'string' ? v : key; };
// Unknown _-methods are no-ops, as everywhere in these client tests.
const loose = { get: (o, k) => (k in o ? o[k] : () => {}) };

function node(props = {}) {
  return {
    style: {}, on: {}, children: [], className: '', textContent: '', value: '', dataset: {},
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { (this.on[type] ||= []).push(fn); },
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = kids; },
    getClientRects() { return this.style.display === 'none' ? [] : [1]; },
    contains: () => false, matches: () => false, dispatchEvent() {}, remove() {}, querySelector: () => null,
    focus() { if (global.document) global.document.activeElement = this; },
    ...props,
  };
}
const setPlatform = (platform) => Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true, writable: true });
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

test.afterEach(() => {
  for (const name of ['localStorage', 'window', 't', 'document']) delete global[name];
  Object.defineProperty(globalThis, 'navigator', realNavigator);
});

// The page-wide key handlers of app-ui.js, with the list's modal and one
// other modal on the page. The member's stored settings, the attributes on
// <html>, whether the screen is a touch screen and whether this is Haven
// Desktop can be given.
async function page({ platform = 'Win32', storage = {}, attrs = [], touch = false, desktop = false, ...state } = {}) {
  const els = {};
  const byId = (id) => (els[id] ||= node({ id }));
  const modal = byId('shortcuts-modal');
  modal.style.display = 'none';
  const box = node({ className: 'modal' });
  modal.querySelector = (sel) => (sel === '.modal' ? box : null);
  const other = node({ id: 'settings-modal', style: { display: 'none' } });
  // Shown: the message box's GIF button, so Ctrl+G has a picker to open.
  byId('gif-btn');
  const capture = [];
  const bubble = [];
  setPlatform(platform);
  global.localStorage = { getItem: (k) => storage[k] ?? null };
  global.window = {
    matchMedia: (q) => ({ matches: touch && q === '(hover: none) and (pointer: coarse)' }),
    ...(desktop && { havenDesktop: { shortcuts: {} } }),
  };
  global.t = english;
  global.document = {
    activeElement: null,
    documentElement: { hasAttribute: (a) => attrs.includes(a) },
    getElementById: byId,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.split(', ').includes('.modal-overlay') ? [modal, other] : []),
    addEventListener: (type, fn, capturing) => { if (type === 'keydown') (capturing === true ? capture : bubble).push(fn); },
    createElement: (tag) => node({ tagName: tag.toUpperCase() }),
  };
  const calls = [];
  const app = new Proxy({
    ...(await load('app-ui.js')),
    _enterSends: (await load('app-composer.js'))._enterSends,
    _buildHotkeyString: (await load('app-sounds.js'))._buildHotkeyString,
    currentChannel: 'general',
    replyingTo: null,
    _recordingHotkeyFor: null,
    _soundHotkeys: {},
    _shortcutsFocusBack: null,
    _openQuickSwitcher: () => calls.push('quick switcher'),
    _navigateChannel: (d) => calls.push(`channel ${d}`),
    _navigateUnreadChannel: (d) => calls.push(`unread channel ${d}`),
    _markAllRead: () => calls.push('mark all read'),
    _toggleEmojiPicker: () => calls.push('emoji picker'),
    _toggleGifPicker: (where) => calls.push(`gif picker ${where}`),
    _clearReply: () => calls.push('cancel reply'),
    _jumpToLatest: () => calls.push('jump to latest'),
    _toggleMute: () => calls.push('mute'),
    _toggleDeafen: () => calls.push('deafen'),
    ...state,
  }, loose);
  app._bindAppChrome();
  // The capture-phase listeners run first, in the order they were added, up
  // to one that stops the key at once, then, unless one of them stopped the
  // key, the page-wide shortcuts. Returns whether the key was kept from the
  // browser.
  const press = (ev) => {
    let prevented = false;
    let stopped = false;
    let immediate = false;
    const e = {
      code: '', target: node(), preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; },
      stopImmediatePropagation: () => { stopped = immediate = true; }, ...ev,
    };
    for (const fn of capture) { fn(e); if (immediate) break; }
    if (!stopped) bubble.forEach(fn => fn(e));
    return prevented;
  };
  const open = () => modal.style.display === 'flex';
  // The list as shown: "# group" lines, then "keys = what they do" rows.
  const list = () => byId('shortcuts-list').children.flatMap(n => (n.className === 'shortcut-table'
    ? n.children.map(r => `${r.children[1].textContent} = ${r.children[0].textContent}`)
    : [`# ${n.textContent}`]));
  return { app, els, modal, box, other, calls, press, open, list };
}

const slash = (extra = {}) => ({ key: '/', code: 'Slash', ctrlKey: true, ...extra });

test('Ctrl+/ opens the list, Ctrl+/ again closes it, and the key is kept from the browser', async () => {
  const { press, open, list } = await page();
  assert.equal(press(slash()), true);
  assert.equal(open(), true);
  assert.ok(list().length > 20);
  assert.equal(press(slash()), true);
  assert.equal(open(), false);
});

test('Cmd+/ opens it too, and so does a slash typed with Shift on a layout that needs it', async () => {
  const mac = await page({ platform: 'MacIntel' });
  mac.press(slash({ ctrlKey: false, metaKey: true }));
  assert.equal(mac.open(), true);
  const german = await page();
  german.press(slash({ shiftKey: true, code: 'Digit7' }));
  assert.equal(german.open(), true);
});

test('a held key opens it once, and a plain slash, AltGr or Ctrl+Shift+/ (a question mark) do nothing', async () => {
  const { press, open } = await page();
  press(slash());
  press(slash({ repeat: true }));
  assert.equal(open(), true);
  for (const ev of [{ key: '/', code: 'Slash' }, slash({ altKey: true }), slash({ key: '?', shiftKey: true })]) {
    const p = await page();
    assert.equal(p.press(ev), false);
    assert.equal(p.open(), false);
  }
});

test('the Keyboard Shortcuts button in Settings opens it', async () => {
  const { els, open, list } = await page();
  els['shortcuts-show-btn'].on.click[0]();
  assert.equal(open(), true);
  assert.ok(list().includes('Ctrl+/ = Show or hide this list'));
});

test('Escape closes it, and a click outside it closes it but one inside does not', async () => {
  const { press, open, modal } = await page();
  press(slash());
  assert.equal(press({ key: 'Escape' }), true);
  assert.equal(open(), false);
  press(slash());
  modal.on.click[0]({ target: node({ id: 'shortcuts-list' }) });
  assert.equal(open(), true);
  modal.on.click[0]({ target: modal });
  assert.equal(open(), false);
});

test('opened from Settings, Escape closes only the list and Settings stays open', async () => {
  const { els, press, open, other, calls } = await page();
  other.style.display = 'flex';
  els['shortcuts-show-btn'].on.click[0]();
  press({ key: 'Escape' });
  assert.equal(open(), false);
  assert.equal(other.style.display, 'flex');
  assert.deepEqual(calls, []);
  // With the list closed, Escape closes Settings as before.
  press({ key: 'Escape' });
  assert.equal(other.style.display, 'none');
});

// Some take Escape with a listener on the document added while they are
// open, after the list's own: the voice recording bar, the self-destruct
// dialog, a reaction picker. The press that closes the list is not theirs.
test('the Escape that closes the list leaves a voice message being recorded alone', async () => {
  const { press, open, calls } = await page();
  let recording = true;
  // As _startVoiceMessage adds it.
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); recording = false; } }, true);
  press(slash());
  press({ key: 'Escape' });
  assert.equal(open(), false);
  assert.equal(recording, true);
  assert.deepEqual(calls, []);
  // With the list closed, Escape cancels the recording as before.
  press({ key: 'Escape' });
  assert.equal(recording, false);
});

// The z-index of the first rule for a selector in a stylesheet.
const zIndex = (css, selector) => {
  const text = fs.readFileSync(path.join(root, 'public', 'css', css), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .find(([, sel, body]) => sel.split(',').map(s => s.trim()).includes(selector) && /z-index:/.test(body));
  assert.ok(rule, `a z-index for ${selector} in ${css}`);
  return Number(rule[2].match(/z-index:\s*(\d+)/)[1]);
};

test('it opens in front of the picture viewer, whose keys it lists, and of a profile card', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'app.html'), 'utf8');
  const style = html.match(/id="shortcuts-modal" style="([^"]*)"/)?.[1] ?? '';
  const list = Number(style.match(/z-index:\s*(\d+)/)?.[1] ?? zIndex('style-profile-servers-modals.css', '.modal-overlay'));
  assert.ok(list > zIndex('style-profile-servers-modals.css', '.image-lightbox'), `${list} is above the picture viewer`);
  assert.ok(list > zIndex('style-messages.css', '.profile-popup'), `${list} is above a profile card`);
});

// The quick switcher sits above every modal, so it and the list are never
// open together, or the list behind it would take its Escape.
test('Ctrl+/ in the quick switcher closes it and opens the list, and Ctrl+K in the list closes the list', async () => {
  const { els, box, press, open, calls } = await page();
  let removed = false;
  els['quick-switcher-overlay'] = node({ id: 'quick-switcher-overlay', remove() { removed = true; delete els[this.id]; } });
  node({ id: 'quick-switcher-input' }).focus();
  assert.equal(press(slash()), true);
  assert.equal(removed, true);
  assert.equal(open(), true);
  assert.equal(document.activeElement, box);
  press({ key: 'k', code: 'KeyK', ctrlKey: true });
  assert.equal(open(), false);
  assert.deepEqual(calls, ['quick switcher']);
});

test('the list takes the focus, so keys stay out of the message box, and each way of closing it gives the focus back', async () => {
  const { els, modal, box, press, open } = await page();
  const input = els['message-input'] = node({ id: 'message-input', tagName: 'TEXTAREA' });
  els['message-area'] = node({ id: 'message-area' });
  const closers = {
    'Ctrl+/': () => press(slash()),
    Escape: () => press({ key: 'Escape' }),
    'a click outside': () => modal.on.click[0]({ target: modal }),
    // Back in the mobile app and the ✕ hide it and send modal-dismiss.
    'Back or the ✕': () => { modal.style.display = 'none'; modal.on['modal-dismiss'][0](); },
  };
  for (const [name, close] of Object.entries(closers)) {
    input.focus();
    press(slash());
    assert.equal(document.activeElement, box, `opened before ${name}`);
    // A letter typed now is not sent to the message box.
    press({ key: 'a' });
    assert.equal(document.activeElement, box);
    close();
    assert.equal(open(), false, name);
    assert.equal(document.activeElement, input, `${name} gives the focus back`);
  }
});

test('the rows of keys that do nothing for this member are left out, and only those', async () => {
  const rows = async (opts) => { const p = await page(opts); p.press(slash()); return p.list(); };
  const all = await rows();
  const without = (row) => { assert.ok(all.includes(row), row); return all.filter(r => r !== row); };
  // Settings > Chat > Up Arrow Edits Last Message turned off.
  assert.deepEqual(await rows({ storage: { haven_up_arrow_edit: 'false' } }), without('↑ = Edit your last message, from an empty box'));
  assert.deepEqual(await rows({ storage: { haven_up_arrow_edit: 'true' } }), all);
  // A server without GIF search, for a member who cannot set it up.
  assert.deepEqual(await rows({ attrs: ['data-no-gif'] }), without('Ctrl+G = Open or close the GIF picker'));
  // A touch screen, where Enter starts a new line, unless the Send button is
  // hidden, when Enter sends there too.
  assert.deepEqual(await rows({ touch: true }), without('Enter = Send the message, or save an edit'));
  assert.deepEqual(await rows({ touch: true, attrs: ['data-hide-send-btn'] }), all);
  // Haven Desktop, which has its own mute and deafen keys, so the Voice
  // group is left with no rows and goes too.
  const mute = 'Ctrl+Shift+M = Mute or unmute yourself, in a call';
  const deafen = 'Ctrl+Shift+D = Deafen or undeafen yourself, in a call';
  assert.ok(all.includes(mute) && all.includes(deafen) && all.includes('# Voice'));
  assert.deepEqual(await rows({ desktop: true }), all.filter(r => r !== mute && r !== deafen && r !== '# Voice'));
  // Ctrl+Shift+M given to a soundboard sound, which keeps it.
  assert.deepEqual(await rows({ _soundHotkeys: { 'Ctrl+Shift+M': 'airhorn' } }), without(mute));
  assert.deepEqual(await rows({ _soundHotkeys: { 'Ctrl+Shift+M': 'airhorn', 'Ctrl+Shift+D': 'drum' } }), all.filter(r => r !== mute && r !== deafen && r !== '# Voice'));
  assert.deepEqual(await rows({ _soundHotkeys: { 'Ctrl+Shift+N': 'airhorn' } }), all);
  // On a Mac the soundboard names Cmd+Shift+D as Shift+D.
  const mac = async (opts) => { const p = await page({ platform: 'MacIntel', ...opts }); p.press(slash({ ctrlKey: false, metaKey: true })); return p.list(); };
  const macDeafen = 'Cmd+Shift+D = Deafen or undeafen yourself, in a call';
  assert.ok((await mac()).includes(macDeafen));
  assert.equal((await mac({ _soundHotkeys: { 'Shift+D': 'drum' } })).includes(macDeafen), false);
  assert.ok((await mac({ _soundHotkeys: { 'Ctrl+Shift+D': 'drum' } })).includes(macDeafen));
});

test('outside a Mac the keys read Ctrl and Alt, every label is English text, and the groups come in order', async () => {
  const { press, list } = await page();
  press(slash());
  assert.deepEqual(list(), [
    '# Getting around',
    'Ctrl+K = Jump to a channel or DM',
    'Alt+↑ / Alt+↓ = Previous or next channel',
    'Alt+Shift+↑ / Alt+Shift+↓ = Previous or next unread channel',
    'Shift+Esc = Mark everything as read',
    'Ctrl+F = Search messages, or settings while Settings is open',
    'Esc = Close the menu, window, thread or pop-out DM on top, or cancel a reply',
    'Esc = Jump to the newest message, when there is nothing to close',
    'Ctrl+/ = Show or hide this list',
    '# Message box',
    'Enter = Send the message, or save an edit',
    'Shift+Enter = New line, or the next item of a list',
    'Ctrl+Enter = Send later, in a channel',
    '↑ = Edit your last message, from an empty box',
    'Tab / Enter = Pick the highlighted @mention, #channel, :emoji: or /command',
    'Tab / Shift+Tab = Indent or outdent a list item',
    'Ctrl+E = Open or close the emoji picker',
    'Ctrl+G = Open or close the GIF picker',
    'Esc = Cancel the voice message being recorded',
    '# Formatting selected text',
    'Ctrl+B = Bold',
    'Ctrl+I = Italic',
    'Ctrl+U = Underline',
    'Ctrl+Shift+X = Strikethrough',
    'Ctrl+Shift+C = Code',
    'Ctrl+Shift+P = Spoiler',
    'Ctrl+Shift+F = Colored text',
    '# Messages',
    'Shift+click = Delete a message without being asked, on its Delete button',
    'Esc = Cancel an edit',
    '# Voice',
    'Ctrl+Shift+M = Mute or unmute yourself, in a call',
    'Ctrl+Shift+D = Deafen or undeafen yourself, in a call',
    '# Picture viewer',
    '← / → = Previous or next picture',
    '+ / - = Zoom in or out',
    '0 = Reset the zoom',
  ]);
});

test('on a Mac the keys read Cmd and Option, and Send later stays on Ctrl+Enter', async () => {
  const { press, list } = await page({ platform: 'MacIntel' });
  press(slash({ ctrlKey: false, metaKey: true }));
  const rows = list();
  assert.ok(rows.includes('Cmd+K = Jump to a channel or DM'));
  assert.ok(rows.includes('Option+Shift+↑ / Option+Shift+↓ = Previous or next unread channel'));
  assert.ok(rows.includes('Cmd+Shift+X = Strikethrough'));
  assert.ok(rows.includes('Ctrl+Enter = Send later, in a channel'));
  assert.equal(rows.filter(r => /Ctrl|Alt\+/.test(r)).length, 1);
});

// ── Each row against the handler it describes ─────────────────────────

// The rows, as the list is built from them; none when there is no list.
const ui = source('app-ui.js');
const at = ui.indexOf('const SHORTCUTS = ');
const SHORTCUTS = at < 0 ? {} : vm.runInNewContext(`(${ui.slice(at + 18, ui.indexOf('\n};\n', at) + 2)})`);
const NAMED = { up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', esc: 'Escape', enter: 'Enter', tab: 'Tab', slash: '/', plus: '+', minus: '-' };
// The key event for one combination; "mod" as Ctrl, or as Cmd.
const event = (combo, cmd = false) => {
  const keys = combo.split('+');
  const shiftKey = keys.includes('shift');
  const k = keys.at(-1);
  return {
    key: NAMED[k] || (shiftKey ? k.toUpperCase() : k),
    ctrlKey: keys.includes('ctrl') || (keys.includes('mod') && !cmd),
    metaKey: keys.includes('mod') && cmd,
    altKey: keys.includes('alt'),
    shiftKey,
  };
};
// Every combination of a row, and each "mod" one once with Cmd.
const combos = (keys) => keys.split(' ').flatMap(c => (c.includes('mod') ? [event(c), event(c, true)] : [event(c)]));

// The message box: its key handler, with the autocomplete lists and the list
// keys of the real modules.
function textbox(value = '', start = value.length, end = start) {
  return node({
    value, selectionStart: start, selectionEnd: end,
    setSelectionRange(s, e) { this.selectionStart = s; this.selectionEnd = e; },
    setRangeText(text, s, e) { this.value = this.value.slice(0, s) + text + this.value.slice(e); this.selectionStart = this.selectionEnd = s + text.length; },
  });
}
async function messageBox(box = textbox(), state = {}) {
  const els = { 'message-input': box };
  for (const id of ['emoji-dropdown', 'slash-dropdown', 'mention-dropdown', 'channel-dropdown', 'persona-dropdown', 'ferry-dropdown']) els[id] = node({ id, style: { display: 'none' } });
  // Your last message in the channel.
  els.messages = node({ querySelectorAll: () => [node({ dataset: { userId: '1', msgId: '7' } })] });
  global.window = { matchMedia: () => ({ matches: false }) };
  global.localStorage = { getItem: () => null };
  global.t = english;
  global.document = { documentElement: { hasAttribute: () => false }, getElementById: (id) => (els[id] ||= node({ id })), addEventListener() {}, querySelectorAll: () => [] };
  const calls = [];
  const app = new Proxy({
    ...(await load('app-ui.js')), ...(await load('app-autocomplete.js')),
    ...(await load('app-composer-lists.js')), ...(await load('app-composer.js')),
    user: { id: 1 },
    _sendMessage: () => calls.push('send'),
    _openScheduleModal: () => calls.push('send later'),
    _startEditMessage: (el, id) => calls.push(`edit ${id}`),
    ...state,
  }, loose);
  app._bindComposer();
  // Returns whether the key was kept from the browser.
  const type = (ev) => {
    let prevented = false;
    box.on.keydown.forEach(fn => fn({ preventDefault: () => { prevented = true; }, ...ev }));
    return prevented;
  };
  return { box, els, calls, type };
}

// Presses the combination on the page and returns what the handlers did.
const onPage = async (ev, state) => { const p = await page(state); p.press(ev); return p; };
const up = (ev) => (ev.key === 'ArrowUp' ? -1 : 1);
const wraps = (marked) => async (ev) => {
  const { box, type } = await messageBox(textbox('hi', 0, 2));
  assert.equal(type(ev), true);
  assert.equal(box.value, marked);
};

const probes = {
  quick_switcher: async (ev) => assert.deepEqual((await onPage(ev)).calls, ['quick switcher']),
  channel: async (ev) => assert.deepEqual((await onPage(ev)).calls, [`channel ${up(ev)}`]),
  unread_channel: async (ev) => assert.deepEqual((await onPage(ev)).calls, [`unread channel ${up(ev)}`]),
  mark_all_read: async (ev) => assert.deepEqual((await onPage(ev)).calls, ['mark all read']),
  search: async (ev) => assert.equal((await onPage(ev)).els['search-container'].style.display, 'flex'),
  close: async (ev) => {
    const p = await page();
    p.other.style.display = 'flex';
    p.press(ev);
    assert.equal(p.other.style.display, 'none');
    assert.deepEqual(p.calls, []);
    assert.deepEqual((await onPage(ev, { replyingTo: { id: 3 } })).calls, ['cancel reply']);
  },
  jump_latest: async (ev) => assert.deepEqual((await onPage(ev)).calls, ['jump to latest']),
  this_list: async (ev) => assert.equal((await onPage(ev)).open(), true),
  send: async (ev) => {
    const { calls, type } = await messageBox(textbox('hello'));
    assert.equal(type(ev), true);
    assert.deepEqual(calls, ['send']);
  },
  new_line: async (ev) => {
    // The browser's own new line, with nothing sent.
    const plain = await messageBox(textbox('hello'));
    assert.equal(plain.type(ev), false);
    assert.deepEqual(plain.calls, []);
    const list = await messageBox(textbox('- milk'));
    list.type(ev);
    assert.equal(list.box.value, '- milk\n- ');
  },
  send_later: async (ev) => {
    const { calls, type } = await messageBox(textbox('hello'));
    type(ev);
    assert.deepEqual(calls, ['send later']);
  },
  edit_last: async (ev) => {
    const { calls, type } = await messageBox();
    assert.equal(type(ev), true);
    assert.deepEqual(calls, ['edit 7']);
  },
  pick_suggestion: async (ev) => {
    const { els, calls, type } = await messageBox(textbox('@bo'));
    els['mention-dropdown'].style.display = '';
    els['mention-dropdown'].querySelector = (sel) => (sel === '.mention-item.active' ? { click: () => calls.push('picked') } : null);
    assert.equal(type(ev), true);
    assert.deepEqual(calls, ['picked']);
  },
  indent: async (ev) => {
    const { box, type } = await messageBox(textbox(ev.shiftKey ? '  - milk' : '- milk'));
    assert.equal(type(ev), true);
    assert.equal(box.value, ev.shiftKey ? '- milk' : '  - milk');
  },
  emoji: async (ev) => assert.deepEqual((await onPage(ev)).calls, ['emoji picker']),
  gif: async (ev) => assert.deepEqual((await onPage(ev)).calls, ['gif picker main']),
  bold: wraps('**hi**'),
  italic: wraps('*hi*'),
  underline: wraps('__hi__'),
  strike: wraps('~~hi~~'),
  code: wraps('`hi`'),
  spoiler: wraps('||hi||'),
  color: wraps('c#(51,153,255)hi#c'),
  toggle_mute: async (ev) => assert.deepEqual((await onPage(ev, { voice: { inVoice: true } })).calls, ['mute']),
  toggle_deafen: async (ev) => assert.deepEqual((await onPage(ev, { voice: { inVoice: true } })).calls, ['deafen']),
  // These handlers sit in code that needs a recorder, a message or a
  // rendered list to run, so the test reads them instead.
  cancel_voice: async (ev) => {
    assert.equal(ev.key, 'Escape');
    assert.match(source('app-composer.js'), /this\._voiceRecKeyHandler = \(e\) => \{ if \(e\.key === 'Escape'\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); this\._stopVoiceMessage\(false\); \} \};/);
  },
  delete_now: async () => {
    // The channel's Delete button and the thread's.
    const skips = source('app-message-actions.js').match(/if \(e\.shiftKey \|\| await this\._showConfirmModal\(t\('confirm\.delete_message'\)/g);
    assert.equal(skips?.length, 2);
  },
  cancel_edit: async (ev) => {
    assert.equal(ev.key, 'Escape');
    const content = source('app-message-content.js');
    const edit = content.slice(content.indexOf('\n_startEditMessage('), content.indexOf('\n},', content.indexOf('\n_startEditMessage(')));
    assert.match(edit, /if \(e\.key === 'Escape'\) \{\n\s+e\.preventDefault\(\);\n\s+cancel\(\);/);
  },
  picture: async (ev) => {
    const lb = node({ id: 'image-lightbox', style: { display: 'flex' } });
    const keys = [];
    global.document = { getElementById: (id) => (id === 'image-lightbox' ? lb : node({ id })), addEventListener: (type, fn) => type === 'keydown' && keys.push(fn) };
    const calls = [];
    const app = new Proxy({ ...(await load('app-media.js')), _lightboxNavigate: (d) => calls.push(`picture ${d}`) }, loose);
    app._setupLightbox();
    keys.forEach(fn => fn(ev));
    assert.deepEqual(calls, [`picture ${ev.key === 'ArrowLeft' ? -1 : 1}`]);
  },
};
// The picture viewer's zoom keys, on an open viewer with a picture in it.
async function zoomed(ev) {
  const lb = node({ id: 'image-lightbox', style: { display: 'flex' }, clientWidth: 800, clientHeight: 600 });
  const img = node({ id: 'lightbox-img', offsetLeft: 0, offsetTop: 0, offsetWidth: 400, offsetHeight: 300 });
  const keys = [];
  global.window = { addEventListener() {} };
  global.document = { getElementById: (id) => ({ 'image-lightbox': lb, 'lightbox-img': img })[id] || null, addEventListener: (type, fn) => type === 'keydown' && keys.push(fn) };
  const scales = [];
  const app = new Proxy({ ...(await load('app-image-zoom.js')), _izApply() { scales.push(this._iz.st.scale); } }, loose);
  app._setupImageZoom();
  app._iz.st = { scale: 2, tx: 0, ty: 0 };
  let prevented = false;
  keys.forEach(fn => fn({ ...ev, preventDefault: () => { prevented = true; }, stopPropagation() {} }));
  assert.equal(prevented, true);
  return scales.at(-1);
}
probes.zoom = async (ev) => {
  const scale = await zoomed(ev);
  assert.ok(ev.key === '+' ? scale > 2 : scale < 2, `${ev.key} zooms ${ev.key === '+' ? 'in' : 'out'}`);
};
probes.zoom_reset = async (ev) => assert.equal(await zoomed(ev), 1);

test('every row has a check, and every check a row', () => {
  const rows = Object.values(SHORTCUTS).flat().map(([, what]) => what);
  assert.deepEqual([...rows].sort(), Object.keys(probes).sort());
});

for (const [group, rows] of Object.entries(SHORTCUTS)) {
  for (const [keys, what] of rows) {
    test(`${group}: ${keys} does what "${what}" says${keys.includes('mod') ? ', with Ctrl or Cmd' : ''}`, async () => {
      for (const ev of combos(keys)) await probes[what](ev);
    });
  }
}
