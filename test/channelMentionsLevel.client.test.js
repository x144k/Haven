'use strict';

// Only @mentions for a channel, chosen by the member in its menu, and mute
// for a whole category from its header. The real channel menu, category,
// mute, new-message and preference sync code runs here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const CHANNELS = [
  { id: 1, code: 'general', name: 'general', is_dm: 0, category: 'Chat' },
  { id: 2, code: 'memes', name: 'memes', is_dm: 0, category: 'chat' },
  { id: 3, code: 'memes-old', name: 'old', is_dm: 0, parent_channel_id: 2 },
  { id: 4, code: 'secret', name: 'secret', is_dm: 0, category: 'Chat' },
  { id: 5, code: 'raids', name: 'raids', is_dm: 0, category: 'Games' },
  { id: 6, code: 'lfg', name: 'lfg', is_dm: 0, category: 'Games', default_notify: 'muted' },
  { id: 7, code: 'dmbob000', name: 'bob', is_dm: 1, category: 'Chat' },
];

function makeApp({ stored = {}, serverPrefs = null, currentChannel = 'general' } = {}) {
  const store = { haven_token: 'tok', haven_hidden_channels: '["secret"]', ...stored };
  const posts = [];
  const requests = [];
  const popups = [];
  const toasts = [];
  // Every element this test does not look at: any property is another such
  // element, and it can be called, so the menu binders run as in the page.
  const listeners = {};
  const stub = (sel) => new Proxy(function () {}, {
    get: (f, k) => {
      if (k === 'addEventListener') return (ev, fn) => { listeners[`${sel} ${ev}`] = fn; };
      if (k === 'querySelectorAll' || k === 'children') return () => [];
      if (k === 'value') return '';
      if (k === Symbol.toPrimitive) return () => '';
      if (k === 'then') return undefined;
      return stub(`${sel}.${String(k)}`);
    },
    apply: () => stub(`${sel}()`),
    set: () => true,
  });
  const context = vm.createContext({
    module: { exports: {} }, console, setTimeout, clearTimeout, URLSearchParams, t: (key) => key,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    fetch: (url, opts = {}) => {
      requests.push([opts.method || 'GET', url, opts.body]);
      if (opts.method === 'POST') posts.push(JSON.parse(opts.body));
      return Promise.resolve({ ok: true, json: async () => serverPrefs });
    },
    document: { hidden: false, visibilityState: 'visible', hasFocus: () => true, getElementById: (id) => stub(`#${id}`), querySelector: (sel) => stub(sel), querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, body: stub('body') },
    window: { havenDesktop: { notify: (title, body, o) => popups.push(o.channelCode) } },
  });
  const methods = {};
  for (const file of ['app-socket-channels.js', 'app-server-mute.js', 'app-channel-unread.js', 'app-thread-unread.js', 'app-mentions.js', 'app-utilities.js', 'app-channel-categories.js', 'app-channel-menu.js']) {
    context.module = { exports: {} };
    vm.runInContext(`(function () {\n${read(`public/js/modules/${file}`).replace(/^export default/m, 'module.exports =')}\n})();`, context);
    Object.assign(methods, context.module.exports);
  }
  const handlers = {};
  const sounds = [];
  const base = {
    ...methods,
    socket: { on: (ev, h) => { handlers[ev] = h; }, emit() {}, off() {} },
    channels: CHANNELS.map(c => ({ ...c })),
    user: { id: 1, username: 'ann', roles: [] },
    currentChannel,
    unreadCounts: {},
    serverSettings: {},
    userStatus: 'online',
    _userPrefs: {},
    _activeDMPip: null,
    _noMoreFuture: true,
    _coupledToBottom: true,
    _dmPublicKeys: {},
    _mentionableRoles: [],
    _threadUnread: new Map(),
    _unseenMentions: [],
    _serverMuteReady: false,
    _pushSubscription: null,
    _channelPrefsSynced: false,
    // Every message may sound and pop up, so only the channel's level keeps
    // one quiet.
    notifications: {
      play: (kind) => sounds.push(kind), speak() {},
      enabled: true, mentionsEnabled: true, repliesEnabled: true, dmEnabled: true, roleMentionsEnabled: true, popupAllowed: () => true,
    },
    _dmSortMode: () => 'alpha',
    _getNickname: (id, name) => name,
    _maskSpoilers: (s) => s,
    _escapeHtml: (s) => s,
    _getHiddenChannels: () => JSON.parse(store.haven_hidden_channels || '[]'),
    _mentionsPersist: () => {},
    _mentionsSeenUpTo: () => 0,
    _showToast: (msg, type) => toasts.push([msg, type]),
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  base._listenChannelsAndMessages.call(app);
  let nextId = 100;
  const send = (channelCode, content, extra = {}) =>
    handlers['new-message']({ channelCode, message: { id: nextId++, user_id: 2, username: 'bob', content, ...extra } });
  const list = (key) => JSON.parse(store[key] || '[]');
  return { app, base, store, list, posts, requests, popups, toasts, sounds, send, listeners, context };
}

// A category header as app-channels.js draws it, decorated by the real
// code; returns the listeners it was given.
function header(app, cat = 'Chat') {
  const handlers = {};
  const nameEl = { classList: { add() {}, remove() {} }, dataset: {}, textContent: '' };
  const label = {
    dataset: {}, title: '', children: [],
    classList: { add() {}, toggle() {} },
    querySelector: () => nameEl,
    addEventListener: (ev, fn) => { handlers[ev] = fn; },
  };
  app._decorateCategoryLabel(label, cat, false);
  return handlers;
}

// Enough of the page for _showCategoryMenu: the menus it adds to the body
// and the listeners it puts on the document.
function menuPage(context) {
  const opened = [];
  const doc = [];
  context.window.innerWidth = 1000;
  context.window.innerHeight = 800;
  context.document.getElementById = () => null;
  context.document.body = { appendChild: (el) => opened.push(el) };
  context.document.addEventListener = (ev, fn, capture) => doc.push([ev, fn, capture]);
  context.document.removeEventListener = (ev, fn) => { const i = doc.findIndex(([e, f]) => e === ev && f === fn); if (i >= 0) doc.splice(i, 1); };
  context.document.createElement = () => {
    const el = { style: {}, handlers: {}, removed: false };
    el.getBoundingClientRect = () => ({ right: 10, bottom: 10, width: 10, height: 10 });
    el.addEventListener = (ev, fn) => { el.handlers[ev] = fn; };
    el.contains = () => false;
    el.remove = () => { el.removed = true; };
    return el;
  };
  return { opened, doc };
}

test('Only @mentions in the channel menu saves the level here and on the account, and toggles back', () => {
  assert.match(read('public/app.html'), /<button class="channel-ctx-item" data-action="mute-mentions">@ <span data-i18n="context_menu\.channel\.only_mentions">/);
  const { app, base, list, posts, toasts, listeners } = makeApp();
  base._bindChannelMenu.call(app);
  const click = listeners['#channel-ctx-menu [data-action="mute-mentions"] click'];
  assert.equal(typeof click, 'function', 'the menu item has a click handler');
  base._ctxMenuChannel = 'memes';
  click();
  assert.equal(app._channelNotifyLevel('memes'), 'mentions');
  assert.deepEqual([list('haven_mentions_channels'), list('haven_muted_channels'), list('haven_unmuted_channels')], [['memes'], [], []]);
  assert.deepEqual(posts, [{ code: 'memes', muted: 'mentions' }]);
  assert.deepEqual(toasts.at(-1), ['toasts.channel_only_mentions', 'success']);
  click();
  assert.equal(app._channelNotifyLevel('memes'), 'all');
  assert.deepEqual([list('haven_mentions_channels'), list('haven_unmuted_channels')], [[], ['memes']]);
  assert.deepEqual(posts.at(-1), { code: 'memes', muted: false });
  assert.deepEqual(toasts.at(-1), ['toasts.channel_all_messages', 'success']);
});

test('muting a channel set to Only @mentions replaces the level, and the reverse', () => {
  const { app, list, posts } = makeApp();
  app._setChannelLevel('memes', 'mentions');
  app._setChannelMuted('memes', true);
  assert.equal(app._channelNotifyLevel('memes'), 'muted');
  assert.deepEqual([list('haven_mentions_channels'), list('haven_muted_channels')], [[], ['memes']]);
  app._setChannelLevel('memes', 'mentions');
  assert.equal(app._channelNotifyLevel('memes'), 'mentions');
  assert.deepEqual([...app._mutedChannelList()], ['lfg']);
  assert.deepEqual(posts.map(p => p.muted), ['mentions', true, 'mentions']);
});

test('Only @mentions keeps ordinary messages quiet but lets mentions and replies through, and still counts unread', async () => {
  const { app, send, sounds, popups } = makeApp({ stored: { haven_mentions_channels: '["memes"]' } });
  await send('memes', 'just chatting');
  assert.deepEqual([sounds, popups], [[], []], 'no sound or pop-up for an ordinary message');
  assert.equal(app.unreadCounts.memes, 1, 'the unread count still shows');
  await send('memes', 'hey @ann look');
  await send('memes', 'ok', { replyContext: { user_id: 1 } });
  assert.deepEqual(sounds, ['mention', 'reply']);
  assert.deepEqual(popups, ['memes', 'memes']);
  await send('raids', 'just chatting');
  assert.deepEqual(sounds.at(-1), 'message', 'a channel left on every message still sounds');
});

test('your own Only @mentions beats a channel muted by default', async () => {
  const { app, send, sounds } = makeApp({ stored: { haven_mentions_channels: '["lfg"]' } });
  assert.equal(app._channelNotifyLevel('lfg'), 'mentions');
  assert.deepEqual([...app._mutedChannelList()], []);
  await send('lfg', 'anyone up?');
  await send('lfg', '@ann you in?');
  assert.deepEqual(sounds, ['mention']);
  assert.equal(app.unreadCounts.lfg, 2);
});

test('the account level loads at start: the server wins, and one chosen only here is sent', async () => {
  const { app, list, requests } = makeApp({
    stored: { haven_mentions_channels: '["memes","raids","general"]', haven_unmuted_channels: '["lfg","memes"]' },
    serverPrefs: { muted: ['raids'], all: ['general'], mentions: ['lfg'] },
  });
  await app._bootstrapChannelPrefs();
  assert.deepEqual(list('haven_mentions_channels').sort(), ['lfg', 'memes']);
  assert.deepEqual(list('haven_muted_channels'), ['raids']);
  assert.deepEqual(list('haven_unmuted_channels'), ['general']);
  assert.equal(app._channelNotifyLevel('lfg'), 'mentions', 'set on another device');
  assert.equal(app._channelNotifyLevel('raids'), 'muted', 'the server wins over this device');
  assert.deepEqual(requests, [
    ['GET', '/api/user/channel-prefs', undefined],
    ['POST', '/api/user/channel-prefs/mute', '{"code":"memes","muted":"mentions"}'],
  ]);
});

test('the channel menu ticks Only @mentions when it is the level', () => {
  const src = read('public/js/modules/app-channel-context.js');
  assert.match(src, /\[data-action="mute-mentions"\][\s\S]{0,200}_channelNotifyLevel\(code\) === 'mentions' \? '✓ '/);
});

test('muting a category mutes each of its channels and sub-channels for you, and no others', async () => {
  const { app, list, posts, toasts, send, sounds, popups } = makeApp();
  assert.equal(app._categoryMuted('Chat'), false);
  app._setCategoryMuted('Chat', true);
  assert.deepEqual(list('haven_muted_channels'), ['general', 'memes', 'secret', 'memes-old']);
  assert.deepEqual(posts, [{ code: 'general', muted: true }, { code: 'memes', muted: true }, { code: 'secret', muted: true }, { code: 'memes-old', muted: true }]);
  assert.equal(app._categoryMuted('CHAT'), true, 'the name is matched regardless of case, as the sidebar groups it');
  assert.equal(app._channelNotifyLevel('raids'), 'all', 'another category is left alone');
  assert.equal(app._channelNotifyLevel('dmbob000'), 'all', 'a DM is left alone');
  // Hiding a channel takes it off the sidebar but does not quiet it, so
  // one you hid is muted with the rest.
  assert.equal(app._channelNotifyLevel('secret'), 'muted');
  await send('secret', 'just chatting');
  assert.deepEqual([sounds, popups], [[], []]);
  assert.deepEqual(toasts.at(-1), ['channels.category_muted', 'success']);
  // Added to the category later: a category is only a name on each
  // channel, so it keeps its own setting.
  app.channels.push({ id: 8, code: 'later', name: 'later', is_dm: 0, category: 'Chat' });
  assert.equal(app._channelNotifyLevel('later'), 'all');
  assert.equal(app._categoryMuted('Chat'), false);
});

test('unmuting a category hears every channel in it again, a muted default included', () => {
  const { app, list } = makeApp({ stored: { haven_muted_channels: '["raids"]' } });
  assert.equal(app._categoryMuted('Games'), true, 'raids muted by you and lfg muted by default');
  app._setCategoryMuted('Games', false);
  assert.equal(app._channelNotifyLevel('raids'), 'all');
  assert.equal(app._channelNotifyLevel('lfg'), 'all');
  assert.deepEqual(list('haven_unmuted_channels').sort(), ['lfg', 'raids']);
  assert.equal(app._categoryMuted('Games'), false);
});

test('every member can open the category menu from a header', () => {
  const { app, base } = makeApp();
  const opened = [];
  base._showCategoryMenu = (e, cat) => opened.push(cat);
  base.user = { id: 1, username: 'ann', isAdmin: false };
  base._hasPerm = () => false;
  const handlers = header(app);
  assert.equal(typeof handlers.contextmenu, 'function', 'a member who manages nothing still gets the menu');
  handlers.contextmenu({ preventDefault() {} });
  assert.deepEqual(opened, ['Chat']);
});

test('a long press on a header opens the menu where the finger rests, as on an iPhone, which sends no contextmenu', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, base } = makeApp();
  const opened = [];
  base._showCategoryMenu = (e, cat) => opened.push([cat, e.clientX, e.clientY]);
  const handlers = header(app);
  const touch = (type, x = 40, y = 120, extra = {}) => {
    const e = { touches: [{ clientX: x, clientY: y }], cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    handlers[type](e);
    return e;
  };
  touch('touchstart', 40, 120);
  t.mock.timers.tick(549);
  assert.deepEqual(opened, []);
  t.mock.timers.tick(1);
  assert.deepEqual(opened, [['Chat', 40, 120]]);
  assert.equal(touch('touchend').defaultPrevented, true, 'the tap left behind neither folds the category nor closes the menu');
  // A tap is still a tap, and folds the category.
  touch('touchstart');
  t.mock.timers.tick(100);
  assert.equal(touch('touchend').defaultPrevented, false);
  t.mock.timers.tick(1000);
  // A scroll, a lift, a second finger or Android's own contextmenu cancels
  // it; a finger that only trembles does not.
  touch('touchstart', 40, 120);
  touch('touchmove', 40, 131);
  t.mock.timers.tick(600);
  touch('touchstart', 40, 120);
  touch('touchcancel');
  t.mock.timers.tick(600);
  touch('touchstart', 40, 120, { touches: [{ clientX: 40, clientY: 120 }, { clientX: 90, clientY: 160 }] });
  t.mock.timers.tick(600);
  assert.deepEqual(opened.length, 1);
  touch('touchstart', 40, 120);
  t.mock.timers.tick(400);
  handlers.contextmenu({ preventDefault() {}, clientX: 41, clientY: 121 });
  t.mock.timers.tick(600);
  assert.deepEqual(opened, [['Chat', 40, 120], ['Chat', 41, 121]], 'Android\'s contextmenu opened it once');
  touch('touchstart', 40, 120);
  touch('touchmove', 44, 123);
  t.mock.timers.tick(550);
  assert.deepEqual(opened.at(-1), ['Chat', 40, 120]);
  assert.equal(opened.length, 3);
});

test('the category menu closes a channel or DM menu, and a click or right-click elsewhere closes it', async () => {
  const { app, base, context } = makeApp();
  const { opened, doc } = menuPage(context);
  const closed = [];
  base._closeChannelCtxMenu = () => closed.push('channel');
  base._closeDmCtxMenu = () => closed.push('dm');
  app._showCategoryMenu({ clientX: 5, clientY: 5 }, 'Chat');
  assert.deepEqual(closed, ['channel', 'dm']);
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(doc.map(([ev, , capture]) => [ev, capture]), [['click', true], ['contextmenu', true]]);
  // Right-clicking a channel, which opens its own menu.
  doc.find(([ev]) => ev === 'contextmenu')[1]({ target: {} });
  assert.equal(opened.at(-1).removed, true);
  assert.deepEqual(doc, [], 'both listeners are taken off');
});

test('the category menu offers mute or unmute to everyone and the short name only to managers', () => {
  const { app, base, context, list } = makeApp();
  const { opened } = menuPage(context);
  const choose = (menu, act) => menu.handlers.click({ target: { closest: () => ({ dataset: { act } }) } });
  base.user = { id: 1, username: 'ann', isAdmin: false };
  base._hasPerm = () => false;
  app._showCategoryMenu({ clientX: 5, clientY: 5 }, 'Chat');
  const member = opened.at(-1);
  assert.match(member.innerHTML, /data-act="mute">🔕 channels\.mute_category</);
  assert.doesNotMatch(member.innerHTML, /data-act="short"/);
  choose(member, 'mute');
  assert.equal(member.removed, true);
  assert.deepEqual(list('haven_muted_channels'), ['general', 'memes', 'secret', 'memes-old']);
  base._hasPerm = (perm) => perm === 'manage_server';
  app._showCategoryMenu({ clientX: 5, clientY: 5 }, 'Chat');
  const manager = opened.at(-1);
  assert.match(manager.innerHTML, /data-act="short">✏️ channels\.category_short_title/);
  assert.match(manager.innerHTML, /data-act="unmute">🔔 channels\.unmute_category</);
  choose(manager, 'unmute');
  assert.deepEqual(list('haven_muted_channels'), []);
});

test('a category muted from its header follows Let @mentions through muted channels', async () => {
  const off = makeApp();
  off.app._setCategoryMuted('Chat', true);
  await off.send('memes', 'hey @ann look');
  assert.deepEqual([off.sounds, off.popups], [[], []], 'off: a mention stays quiet, as in any muted channel');
  const on = makeApp();
  on.base._userPrefs = { mentions_through_mute: 'true' };
  on.app._setCategoryMuted('Chat', true);
  await on.send('memes', 'hey @ann look');
  await on.send('memes', 'just chatting');
  assert.deepEqual([on.sounds, on.popups], [['mention'], ['memes']], 'on: the mention comes through and nothing else');
});
