'use strict';
// Mark Unread on a message, from its menu, the hover bar or Alt+click: the
// NEW MESSAGES line goes above it, the channel's count becomes what the
// server says is unread from there on, and the open channel stays unread,
// as in Discord, until you send a message in it or leave it and come back.
//
// These run the real message actions and menu, the pop-out DM's actions, the
// new-message, message-history, channel-read and code rotation handlers, the
// tab-return and focus handlers, the unread resync and the mark-read timer,
// against a stand-in DOM, socket and server, set up as in
// awayLine.client.test.js.
//
//   node --test test/markUnread.client.test.js

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { FakeElement, makeDocument } = require('./fakeDom');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

// What the feed code uses beyond fakeDom. A fragment hands its children over.
const appendChild = FakeElement.prototype.appendChild;
FakeElement.prototype.appendChild = function (child) {
  if (child.tagName !== '#fragment') return appendChild.call(this, child);
  [...child.childNodes].forEach((n) => appendChild.call(this, n));
  return child;
};
FakeElement.prototype.scrollIntoView = function () {};
FakeElement.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 });
FakeElement.prototype.insertBefore = function (node, ref) {
  if (node.parentNode) node.parentNode.removeChild(node);
  node.parentNode = this;
  const i = ref ? this.childNodes.indexOf(ref) : -1;
  if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
  return node;
};
FakeElement.prototype.before = function (node) { this.parentNode.insertBefore(node, this); };
FakeElement.prototype.closest = function (selector) {
  const selectors = selector.split(',').map((s) => s.trim());
  for (let el = this; el && el.nodeType === 1; el = el.parentNode) if (selectors.some((s) => el._matches(s))) return el;
  return null;
};
// The sidebar badge is looked up with :not().
const matches = FakeElement.prototype._matches;
FakeElement.prototype._matches = function (selector) {
  const not = selector.match(/^(.*):not\((.*)\)$/);
  return not ? matches.call(this, not[1]) && !matches.call(this, not[2]) : matches.call(this, selector);
};
// A button's click() reaches the lists' delegated handlers.
FakeElement.prototype.click = function () {
  for (let el = this; el; el = el.parentNode) el.dispatch('click', { target: this, button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false });
};
FakeElement.prototype.contains = function (node) {
  for (let el = node; el; el = el.parentNode) if (el === this) return true;
  return false;
};
Object.defineProperty(FakeElement.prototype, 'nextElementSibling', {
  get() { const sibs = this.parentNode ? this.parentNode.children : []; return sibs[sibs.indexOf(this) + 1] || null; },
});
Object.defineProperty(FakeElement.prototype, 'previousElementSibling', {
  get() { const sibs = this.parentNode ? this.parentNode.children : []; return sibs[sibs.indexOf(this) - 1] || null; },
});

const GENERAL = { code: 'general1', name: 'general', latestMessageId: 100 };
const OTHER = { code: 'other001', name: 'other', latestMessageId: 300 };
const DM = { code: 'dm000001', name: 'dm', is_dm: 1, latestMessageId: 100 };
const msg = (id, user_id = 2) => ({ id, user_id, content: `m${id}` });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const settle = () => new Promise((resolve) => setImmediate(resolve));

// The server: the channel's history and the member's read position. A
// mark-read comes back to the device that sent it as a channel-read, as it
// does to the account's other devices (channelReadEvents.js), and so does a
// mark-unread, with the count of messages from others after the new
// position (readPositions.markUnread). Reads of other channels leave this
// one's position alone.
function makeServer(code) {
  const server = {
    history: range(41, 100),
    lastRead: 100,
    received: [],
    replies: [],
    held: null,
    tell: null,
    receive(ev, data) {
      server.received.push([ev, data]);
      if (ev === 'mark-read') {
        if (data.code === code) server.lastRead = Math.max(server.lastRead, data.messageId);
        server.tell({ channelCode: data.code, messageId: data.messageId });
      }
      if (ev === 'mark-unread') {
        server.lastRead = server.history.filter((m) => m.id < data.messageId).at(-1)?.id || 0;
        const unreadCount = server.history.filter((m) => m.id > server.lastRead && m.user_id !== 1).length;
        server.tell({ channelCode: data.code, messageId: server.lastRead, unreadCount });
      }
      if (ev === 'get-messages' && !data.before && !data.after && !data.around) {
        server.replies.push({ channelCode: data.code, messages: server.history.slice(-80), lastReadMessageId: server.lastRead });
      }
    },
  };
  return server;
}

function makeSocket(server) {
  const handlers = {};
  const socket = {
    connected: true,
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    once(ev, fn) { (handlers[ev] ||= []).push(fn); },
    off(ev, fn) { handlers[ev] = (handlers[ev] || []).filter((f) => f !== fn); },
    fire: (ev, data) => Promise.all((handlers[ev] || []).map((fn) => fn(data))),
    emit(ev, data) { server.receive(ev, data); },
    connect() {},
    disconnect() {},
  };
  return socket;
}

// The app with #general open and drawn up to message 100, all read.
async function makeApp({ channel = GENERAL } = {}) {
  const doc = makeDocument();
  doc.hidden = false;
  doc.focused = true;
  doc.hasFocus = () => doc.focused;
  doc.createDocumentFragment = () => doc.createElement('#fragment');
  doc.querySelector = (sel) => doc.body.querySelector(sel);
  doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
  for (const id of ['status-server-text', 'status-ping', 'channel-header-name', 'channel-code-display', 'copy-code-btn',
    'search-toggle-btn', 'pinned-toggle-btn', 'pinned-panel', 'message-area', 'no-channel-msg', 'status-channel']) {
    const el = doc.createElement('div');
    el.id = id;
    doc.body.appendChild(el);
  }
  // The sidebar row the badge goes on.
  const row = doc.createElement('div');
  row.className = 'channel-item';
  row.setAttribute('data-code', channel.code);
  doc.body.appendChild(row);
  const feed = doc.createElement('div');
  feed.id = 'messages';
  doc.body.appendChild(feed);
  Object.defineProperty(feed, 'innerHTML', { get: () => '', set: (v) => { if (v === '') feed.replaceChildren(); } });
  feed.style.removeProperty = () => {};
  // At the bottom of the feed.
  Object.assign(feed, { scrollHeight: 4000, clientHeight: 500, scrollTop: 3500 });
  // The pop-out DM, closed.
  const pipPanel = doc.createElement('div');
  pipPanel.id = 'dm-pip-panel';
  const pipList = doc.createElement('div');
  pipList.id = 'dm-pip-messages';
  Object.defineProperty(pipList, 'innerHTML', { get: () => '', set: (v) => { if (v === '') pipList.replaceChildren(); } });
  pipPanel.appendChild(pipList);
  doc.body.appendChild(pipPanel);
  global.document = doc;
  const win = {
    listeners: {},
    addEventListener(type, fn) { (win.listeners[type] ||= []).push(fn); },
    innerWidth: 1200,
    matchMedia: () => ({ matches: false }),
  };
  global.window = win;

  const server = makeServer(channel.code);
  const socket = makeSocket(server);
  // A slow connection holds the answers back until flush().
  server.tell = (data) => (server.held ? server.held.push(data) : queueMicrotask(() => socket.fire('channel-read', data)));
  const flush = async () => {
    for (const data of server.held.splice(0)) await socket.fire('channel-read', data);
    server.held = null;
  };
  // As _createMessageEl does: a stored message carries its id and its
  // author, and its hover bar the Mark Unread button.
  const message = (m) => {
    const el = doc.createElement('div');
    el.className = 'message';
    if (Number.isInteger(m.id) && m.id > 0) el.setAttribute('data-msg-id', m.id);
    el.setAttribute('data-user-id', m.user_id);
    const text = doc.createElement('div');
    text.className = 'message-content';
    const link = doc.createElement('a');
    link.setAttribute('href', 'https://example.com/');
    text.appendChild(link);
    const bar = doc.createElement('div');
    bar.className = 'msg-toolbar';
    const btn = doc.createElement('button');
    btn.setAttribute('data-action', 'mark-unread');
    bar.appendChild(btn);
    el.append(text, bar);
    return el;
  };
  const channels = [{ ...GENERAL }, { ...OTHER }, { ...DM }];
  const base = {
    ...(await load('app-messages.js')),
    ...(await load('app-socket-channels.js')),
    ...(await load('app-socket.js')),
    ...(await load('app-channel-unread.js')),
    ...(await load('app-unread-bar.js')),
    switchChannel: (await load('app-channels.js')).switchChannel,
    _markRead: (await load('app-platform.js'))._markRead,
    _listenFeatureEvents: (await load('app-socket-events.js'))._listenFeatureEvents,
    _bindMessageActions: (await load('app-message-actions.js'))._bindMessageActions,
    _showMessageContextMenu: (await load('app-message-tools.js'))._showMessageContextMenu,
    _hideMessageContextMenu: (await load('app-message-tools.js'))._hideMessageContextMenu,
    _channelMenuItems: (await load('app-message-tools.js'))._channelMenuItems,
    user: { id: 1, username: 'me' },
    channels,
    currentChannel: channel.code,
    unreadCounts: { [channel.code]: 0 },
    socket,
    voice: null,
    notifications: { enabled: false, play() {}, speak() {} },
    forumUnread: {},
    _heldUnread: null,
    _liveNotificationsByChannel: null,
    _swRegistration: null,
    _markReadTimer: null,
    _firstUnseenId: null,
    _awayReadId: null,
    _newestMsgId: null,
    _noMoreFuture: true,
    _coupledToBottom: true,
    _suppressCoupleCheck: false,
    _desktopBadgeFocusBound: false,
    _moveSelectionActive: false,
    _probeTimer: null,
    _lastConnectTime: 0,
    _lastForcedResync: 0,
    _recentWindowResizeAt: null,
    _wakeCheckInterval: null,
    _voiceDisconnectTimer: null,
    _savedVoiceRejoinTimer: null,
    _channelsWatchdog: null,
    _activeDMPip: null,
    _pendingChannelHistoryCode: null,
    _switchChannelSafetyTimer: null,
    _forumLoadingMore: false,
    _forumActive: false,
    _channelView: null,
    _historyBefore: null,
    _historyAfter: null,
    _jumpAsked: null,
    _jumpTargetId: null,
    _unreadMark: null,
    _unreadJump: null,
    _pendingLinkJump: null,
    _pendingE2ENotice: null,
    _msgCtxCloser: null,
    _msgCtxList: null,
    _channelPersonas: new Map(),
    _mutedChannelList: () => [],
    _createMessageEl: message,
    _getMessagesParams: (code) => ({ code }),
    _hasPerm: () => false,
    _canModerate: () => false,
    _pingSend() { this.socket.emit('ping-check'); },
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  base._setupSocketListeners.call(app);
  base._resyncDesktopBadgeOnFocus.call(app);
  base._bindMessageActions.call(app);
  server.lastRead = 100;
  await socket.fire('message-history', { channelCode: channel.code, messages: server.history, lastReadMessageId: 100 });
  test.mock.timers.tick(1000);
  server.received.length = 0;

  const dispatch = async (listeners, type, extra = {}) => {
    for (const fn of [...(listeners[type] || [])]) { fn({ type, ...extra }); await settle(); }
  };
  const row_ = (id) => feed.querySelector(`[data-msg-id="${id}"]`);
  // A click on part of a message. The page's pointerdown listener runs
  // first, as in the browser.
  const click = async (target, extra = {}) => {
    await dispatch(doc.listeners, 'pointerdown');
    feed.dispatch('click', { target, button: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...extra });
    await settle();
  };
  const markUnread = (id) => click(row_(id).querySelector('[data-action="mark-unread"]'));
  const hideTab = () => { doc.hidden = true; doc.focused = false; return dispatch(doc.listeners, 'visibilitychange'); };
  const showTab = async () => {
    doc.hidden = false;
    await dispatch(doc.listeners, 'visibilitychange');
    doc.focused = true;
    await dispatch(win.listeners, 'focus');
  };
  const post = async (m) => {
    server.history.push(m);
    await socket.fire('new-message', { channelCode: app.currentChannel, message: m });
    feed.dispatch('scroll');
    await settle();
  };
  const reply = () => Promise.all(server.replies.splice(0).map((data) => socket.fire('message-history', data)));
  const ids = () => feed.children.map((el) => (el.id === 'new-messages-divider' ? 'NEW' : Number(el.getAttribute('data-msg-id'))));
  // What the page sent, once the mark-read timer has run out.
  const sent = () => {
    test.mock.timers.tick(1000);
    return server.received.splice(0).filter(([ev]) => ev.startsWith('mark-'))
      .map(([ev, data]) => `${ev} ${data.messageId ?? data.code}`);
  };
  const badge = () => row.querySelector('.channel-badge')?.textContent ?? '';
  return { app, doc, feed, server, socket, flush, click, markUnread, row: row_, hideTab, showTab, post, reply, ids, sent, badge, dispatch };
}

test.beforeEach(() => {
  global.t = (key) => key;
  global.frames = [];
  global.requestAnimationFrame = (fn) => global.frames.push(fn);
  global.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
});
test.afterEach(() => {
  test.mock.timers.reset();
  for (const name of ['t', 'document', 'window', 'frames', 'requestAnimationFrame', 'localStorage']) delete global[name];
});

test('Mark Unread draws the line above the message and takes the count of what is unread from the server', async () => {
  const { app, markUnread, ids, sent, badge } = await makeApp();
  await markUnread(95);
  assert.deepEqual(ids().slice(-8), [94, 'NEW', 95, 96, 97, 98, 99, 100]);
  assert.deepEqual(sent(), ['mark-unread 95']);
  // 95 to 100.
  assert.equal(app.unreadCounts.general1, 6);
  assert.equal(badge(), '6');
  assert.equal(ids().filter((id) => id === 'NEW').length, 1);
});

test('the open channel stays unread through clicks, scrolling, coming back to the tab, new messages and a reload of its history', async () => {
  const { app, doc, feed, markUnread, hideTab, showTab, post, reply, socket, ids, sent, badge, dispatch } = await makeApp();
  await markUnread(95);
  sent();
  await dispatch(doc.listeners, 'pointerdown');
  await dispatch(doc.listeners, 'keydown');
  feed.dispatch('scroll');
  await hideTab();
  await showTab();
  await post(msg(101));
  assert.equal(app.unreadCounts.general1, 7);
  assert.equal(badge(), '7');
  // The connection comes back and the channel is drawn again: the line is
  // still above 95, where the server now has it.
  await socket.fire('connect');
  await reply();
  assert.deepEqual(ids().slice(ids().indexOf('NEW') - 1, ids().indexOf('NEW') + 2), [94, 'NEW', 95]);
  assert.deepEqual(sent().filter((s) => s.startsWith('mark-read')), []);
  assert.equal(app.unreadCounts.general1, 7);
});

test('the line stays above the message when nothing from it on was unread and someone else posts', async () => {
  const { app, doc, server, row, markUnread, post, dispatch, ids, sent, badge } = await makeApp();
  // 98 to 100 are yours, so the server counts nothing unread from 98 on.
  for (const m of server.history.filter((m) => m.id >= 98)) {
    m.user_id = 1;
    row(m.id).setAttribute('data-user-id', 1);
  }
  await markUnread(98);
  assert.deepEqual(sent(), ['mark-unread 98']);
  assert.equal(app.unreadCounts.general1, 0);
  await post(msg(101));
  await dispatch(doc.listeners, 'pointerdown');
  assert.deepEqual(ids().slice(-7), [96, 97, 'NEW', 98, 99, 100, 101]);
  assert.equal(badge(), '1');
  assert.deepEqual(sent(), []);
});

test('a line still waiting for the connection to come back gives way to Mark Unread', async () => {
  const { doc, server, socket, markUnread, post, hideTab, showTab, dispatch, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  // Back on the tab with the connection down: the line goes above 101 and
  // is kept for the history a reconnect fetches (_drawAwayLine).
  socket.connected = false;
  server.held = [];
  await showTab();
  assert.deepEqual(ids().slice(-3), [100, 'NEW', 101]);
  await markUnread(95);
  await dispatch(doc.listeners, 'pointerdown');
  assert.deepEqual(ids().slice(-9), [94, 'NEW', 95, 96, 97, 98, 99, 100, 101]);
  assert.equal(ids().filter((id) => id === 'NEW').length, 1);
});

test('sending a message ends it, as in Discord', async () => {
  const { app, markUnread, post, sent, badge } = await makeApp();
  await markUnread(95);
  assert.deepEqual(sent(), ['mark-unread 95']);
  assert.equal(badge(), '6');
  await post(msg(101, 1));
  assert.deepEqual(sent(), ['mark-read 101']);
  assert.equal(app.unreadCounts.general1, 0);
  assert.equal(badge(), '');
  // Read as usual from then on.
  await post(msg(102));
  assert.deepEqual(sent(), ['mark-read 102']);
});

test('leaving the channel keeps it unread, and coming back reads it', async () => {
  const { app, server, markUnread, sent, reply, ids } = await makeApp();
  await markUnread(95);
  sent();
  await app.switchChannel(OTHER.code);
  assert.equal(app.unreadCounts.general1, 6);
  assert.equal(sent().includes('mark-read 100'), false);
  await app.switchChannel(GENERAL.code);
  assert.deepEqual(sent(), ['mark-read 100']);
  assert.equal(app.unreadCounts.general1, 0);
  // The history drawn on the way back has the line above 95.
  server.replies.shift();
  await reply();
  assert.deepEqual(ids().slice(ids().indexOf('NEW') - 1, ids().indexOf('NEW') + 2), [94, 'NEW', 95]);
});

test('a new code for the open channel keeps it unread', async () => {
  const { app, socket, markUnread, reply, sent } = await makeApp();
  await markUnread(95);
  sent();
  // The channel's code rotates and its history is fetched under the new one.
  app.channels[0].id = 7;
  await socket.fire('channel-code-rotated', { channelId: 7, oldCode: GENERAL.code, newCode: 'general2' });
  await reply();
  assert.equal(app.currentChannel, 'general2');
  assert.deepEqual(sent(), []);
  assert.equal(app.unreadCounts.general2, 6);
});

test('a read that a click sent just before Mark Unread, answered after it, leaves the channel unread', async () => {
  const { app, doc, server, row, post, showTab, hideTab, click, flush, sent } = await makeApp();
  // A message came while the tab was hidden. Back on it, the press of an
  // Alt+click on 95 marks the channel read, then the click marks 95 unread,
  // and a slow connection answers both after the click.
  await hideTab();
  await post(msg(101));
  doc.hidden = false;
  doc.focused = true;
  server.held = [];
  await click(row(95).querySelector('.message-content'), { altKey: true });
  assert.deepEqual(sent(), ['mark-read 101', 'mark-unread 95']);
  await flush();
  assert.equal(app.unreadCounts.general1, 7);
  await post(msg(102));
  assert.equal(app.unreadCounts.general1, 8);
  await showTab();
  assert.deepEqual(sent(), []);
});

test('a read of the whole channel that comes after it (on another device, or Mark as Read) ends it', async () => {
  const { app, socket, markUnread, post, sent } = await makeApp();
  await markUnread(95);
  assert.deepEqual(sent(), ['mark-unread 95']);
  assert.equal(app.unreadCounts.general1, 6);
  // Read on the phone up to the newest message.
  await socket.fire('channel-read', { channelCode: GENERAL.code, messageId: 100 });
  assert.equal(app.unreadCounts.general1, 0);
  await post(msg(101));
  assert.deepEqual(sent(), ['mark-read 101']);
});

test('on another device of the account the count changes, and the open channel is read as usual', async () => {
  const { app, socket, post, sent, badge } = await makeApp();
  // Marked unread on the phone.
  await socket.fire('channel-read', { channelCode: GENERAL.code, messageId: 94, unreadCount: 6 });
  assert.equal(app.unreadCounts.general1, 6);
  assert.equal(badge(), '6');
  await post(msg(101));
  assert.deepEqual(sent(), ['mark-read 101']);
  assert.equal(app.unreadCounts.general1, 0);
});

test('Alt+click on a message marks it unread, but not on a part of it with a click of its own, nor with other keys held', async () => {
  const { app, doc, row, click, ids, sent } = await makeApp();
  const content = row(90).querySelector('.message-content');
  const part = (parent, tag, cls, attrs = {}) => {
    const el = doc.createElement(tag);
    el.className = cls;
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    parent.appendChild(el);
    return el;
  };
  // A quote of message 80 that leads back to it (_quoteJumpId).
  row(90).setAttribute('data-quote-of', '80');
  const quote = part(content, 'blockquote', 'chat-blockquote');
  part(quote, 'div', 'chat-blockquote-author');
  const quoted = part(quote, 'div', 'chat-blockquote-body');
  const ownClicks = [
    row(90).querySelector('a'),
    part(content, 'img', 'chat-image'),
    part(content, 'div', 'media-grid-tile'),
    part(content, 'span', 'spoiler'),
    part(content, 'div', 'spoiler-media'),
    part(row(90), 'div', 'reply-banner', { 'data-reply-msg-id': '70' }),
    part(row(90), 'span', 'message-author'),
    part(row(90), 'img', 'message-avatar'),
    part(content, 'span', 'mention', { 'data-mention-user': '2' }),
    part(content, 'span', 'channel-link', { 'data-channel-code': OTHER.code }),
    quoted,
  ];
  for (const target of ownClicks) await click(target, { altKey: true });
  await click(content, { altKey: true, shiftKey: true });
  await click(content);
  assert.deepEqual(sent(), []);
  assert.equal(ids().includes('NEW'), false);
  await click(content, { altKey: true });
  assert.deepEqual(sent(), ['mark-unread 90']);
  assert.equal(app.unreadCounts.general1, 11);
});

test('in Haven Desktop, with Alt alone a shortcut such as push-to-talk, Alt+click is that and not Mark Unread', async () => {
  const { row, click, ids, sent } = await makeApp();
  const content = row(90).querySelector('.message-content');
  let config = { mute: '', deafen: '', ptt: 'Alt', pttMode: 'hold' };
  window.havenDesktop = { shortcuts: { getConfig: async () => config } };
  await click(content, { altKey: true });
  assert.deepEqual(sent(), []);
  assert.equal(ids().includes('NEW'), false);
  // Alt in a combination, or a side button, leaves Alt+click to it.
  config = { mute: 'Alt+M', deafen: '', ptt: 'Mouse4', pttMode: 'hold' };
  await click(content, { altKey: true });
  assert.deepEqual(sent(), ['mark-unread 90']);
});

test('the message menu offers Mark Unread in a channel and a DM, and it works in a DM', async () => {
  const { app, row, doc, sent, ids } = await makeApp({ channel: DM });
  const open = (id) => {
    app._showMessageContextMenu({ clientX: 0, clientY: 0, target: row(id) }, row(id));
    return doc.getElementById('message-context-menu');
  };
  const menu = open(97);
  assert.match(menu.innerHTML, /data-action="mark-unread">✉️ <span>msg_toolbar\.mark_unread</);
  app._hideMessageContextMenu();
  app.currentChannel = GENERAL.code;
  assert.match(app._channelMenuItems(row(97), 97).join(''), /data-action="mark-unread"/);
  app.currentChannel = DM.code;
  // The menu's click handler, given the item the member picked.
  const pick = open(97);
  const item = doc.createElement('button');
  item.setAttribute('data-action', 'mark-unread');
  pick.appendChild(item);
  for (const fn of pick.listeners.click) await fn({ target: item });
  await settle();
  assert.deepEqual(sent(), ['mark-unread 97']);
  assert.equal(app.unreadCounts.dm000001, 4);
  assert.deepEqual(ids().slice(ids().indexOf('NEW') - 1, ids().indexOf('NEW') + 2), [96, 'NEW', 97]);
});

test('in the pop-out DM, Mark Unread from the hover bar, the menu or Alt+click marks the DM unread and closes the pop-out', async () => {
  const { app, doc, server, socket } = await makeApp();
  const pip = await load('app-pip-panels.js');
  Object.assign(app, {
    _closeDMPiP: pip._closeDMPiP,
    _toolbarMenuItems: (await load('app-message-tools.js'))._toolbarMenuItems,
    _escapeHtml: (s) => s,
  });
  pip._bindThreadAndDmPanels.call(app);
  const list = doc.getElementById('dm-pip-messages');
  // The pop-out open on the DM over #general, drawn up to 100.
  const open = () => {
    app._activeDMPip = DM.code;
    list.replaceChildren(...range(95, 100).map((m) => app._createMessageEl(m)));
  };
  const row = (id) => list.querySelector(`[data-msg-id="${id}"]`);
  const sent = () => {
    test.mock.timers.tick(1000);
    return server.received.splice(0).filter(([ev]) => ev.startsWith('mark-')).map(([ev, data]) => `${ev} ${data.code} ${data.messageId}`);
  };

  open();
  row(97).querySelector('[data-action="mark-unread"]').click();
  await settle();
  assert.deepEqual(sent(), [`mark-unread ${DM.code} 97`]);
  assert.equal(app._activeDMPip, null);
  assert.equal(list.children.length, 0);
  // 97 to 100, waiting in the sidebar: a new message there counts up and
  // marks nothing read.
  assert.equal(app.unreadCounts[DM.code], 4);
  await socket.fire('new-message', { channelCode: DM.code, message: msg(101) });
  assert.equal(app.unreadCounts[DM.code], 5);
  assert.deepEqual(sent(), []);
  // Nothing is drawn in #general, open behind it.
  assert.equal(doc.getElementById('new-messages-divider'), null);

  // The right-click menu lists it with the toolbar's other actions, after
  // React, and picking it does the same.
  open();
  const bar = row(98).querySelector('.msg-toolbar');
  for (const action of ['delete', 'react', 'reply']) {
    const btn = doc.createElement('button');
    btn.setAttribute('data-action', action);
    bar.appendChild(btn);
  }
  app._showMessageContextMenu({ clientX: 0, clientY: 0, target: row(98) }, row(98));
  const menu = doc.getElementById('message-context-menu');
  assert.deepEqual([...menu.innerHTML.matchAll(/data-action="([^"]+)"|<hr/g)].map((m) => m[1] || '|'),
    ['reply', '|', 'react', 'mark-unread', '|', 'delete']);
  const item = doc.createElement('button');
  item.setAttribute('data-action', 'mark-unread');
  menu.appendChild(item);
  for (const fn of menu.listeners.click) await fn({ target: item });
  await settle();
  assert.deepEqual(sent(), [`mark-unread ${DM.code} 98`]);
  assert.equal(app._activeDMPip, null);

  open();
  list.dispatch('click', { target: row(99).querySelector('.message-content'), button: 0, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false });
  await settle();
  assert.deepEqual(sent(), [`mark-unread ${DM.code} 99`]);
  assert.equal(app._activeDMPip, null);
});

test('a forum offers no Mark Unread', async () => {
  const { app, row, sent } = await makeApp();
  assert.match(app._channelMenuItems(row(97), 97).join(''), /mark-unread/);
  app.channels[0].is_forum = 1;
  assert.doesNotMatch(app._channelMenuItems(row(97), 97).join(''), /mark-unread/);
  // A forum feed's posts are topics, read on their own.
  app._isForumFeed = () => true;
  app._markUnread(row(97));
  assert.deepEqual(sent(), []);
});

test('the hover bar has Mark Unread in its overflow menu in a channel, a DM and the pop-out DM, not in a forum', async () => {
  global.document = makeDocument();
  const base = {
    ...(await load('app-messages.js')),
    user: { id: 1, isAdmin: false },
    channels: [{ ...GENERAL }, { ...DM }, { code: 'forum001', is_forum: 1 }],
    currentChannel: GENERAL.code,
    serverSettings: {},
    _activeDMPip: null,
    _hasPerm: () => false,
    _canModerate: () => false,
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  const bar = (m) => app._createMessageEl({ user_id: 2, username: 'bob', content: 'hi', created_at: '2026-12-01T09:00:00Z', ...m }, null).innerHTML;
  // Three buttons show by default; the rest are in the overflow menu.
  const inOverflow = /<div class="msg-toolbar-overflow">[^]*data-action="mark-unread" title="msg_toolbar\.mark_unread"/;
  assert.match(bar({ id: 5 }), inOverflow);
  app.currentChannel = DM.code;
  assert.match(bar({ id: 5 }), inOverflow);
  app.currentChannel = GENERAL.code;
  app._activeDMPip = DM.code;
  assert.match(bar({ id: 5, _isDmRender: true }), inOverflow);
  app.currentChannel = 'forum001';
  assert.doesNotMatch(bar({ id: 5 }), /mark-unread/);
  // Nor on a message only you can see, which has no stored id.
  app.currentChannel = GENERAL.code;
  assert.doesNotMatch(bar({ id: -3, ephemeral: true }), /mark-unread/);
});
