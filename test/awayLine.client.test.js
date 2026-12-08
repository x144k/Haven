'use strict';
// Messages that came into the open channel while Haven was in the background
// (a hidden tab, an unfocused Haven Desktop window, a phone app sent to the
// background) got no NEW MESSAGES line: coming back marked the channel read
// and drew nothing, and Haven Desktop could mark each one read as it came in.
// Now coming back draws the line above the first of them.
//
// These run the real tab-return and focus handlers, the unread resync, the
// new-message and message-history handlers and the feed's scroll handler,
// added in the order app.js adds them, against a stand-in DOM, socket and
// server. Like the browser, an event runs its listeners in that order with
// the microtasks in between. The mark-read timer and the handling of a read
// on another device are the real ones too.
//
//   node --test test/awayLine.client.test.js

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
FakeElement.prototype.insertBefore = function (node, ref) {
  if (node.parentNode) node.parentNode.removeChild(node);
  node.parentNode = this;
  const i = ref ? this.childNodes.indexOf(ref) : -1;
  if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
  return node;
};
FakeElement.prototype.before = function (node) { this.parentNode.insertBefore(node, this); };
Object.defineProperty(FakeElement.prototype, 'nextElementSibling', {
  get() { const sibs = this.parentNode ? this.parentNode.children : []; return sibs[sibs.indexOf(this) + 1] || null; },
});
Object.defineProperty(FakeElement.prototype, 'previousElementSibling', {
  get() { const sibs = this.parentNode ? this.parentNode.children : []; return sibs[sibs.indexOf(this) - 1] || null; },
});

const GENERAL = { code: 'general1', name: 'general' };
const OTHER = { code: 'other001', name: 'other' };
const msg = (id, user_id = 2) => ({ id, user_id, content: `m${id}` });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const settle = () => new Promise((resolve) => setImmediate(resolve));

// The server: the channel's history and the member's read position, which
// get-messages reports as it stands when the server handles it. A mark-read
// comes back to the device that sent it as a channel-read, as it does to the
// account's other devices (channelReadEvents.js).
function makeServer() {
  const server = {
    history: range(41, 100),
    lastRead: 100,
    received: [],
    replies: [],
    onRead: null,
    receive(ev, data) {
      server.received.push([ev, data]);
      if (ev === 'mark-read') {
        server.lastRead = Math.max(server.lastRead, data.messageId);
        server.onRead?.(data);
      }
      if (ev === 'get-messages' && !data.before && !data.after && !data.around) {
        server.replies.push({ channelCode: data.code, messages: server.history.slice(-80), lastReadMessageId: server.lastRead });
      }
    },
  };
  return server;
}

// socket.io-client 4.8.3 as the page sees it (node_modules/socket.io/client-dist).
// An emit on a socket that is down waits in a buffer. An emit on a socket
// whose heartbeat ran out (the page was frozen) goes to that buffer and
// closes the socket in a microtask (_hasPingExpired). A reconnect sends the
// buffer before it runs the 'connect' handlers (onconnect).
function makeSocket(server) {
  const handlers = {};
  const socket = {
    connected: true,
    heartbeatOk: true,
    closing: false,
    buffer: [],
    on(ev, fn) { (handlers[ev] ||= []).push(fn); },
    once(ev, fn) { (handlers[ev] ||= []).push(fn); },
    off(ev, fn) { handlers[ev] = (handlers[ev] || []).filter((f) => f !== fn); },
    fire: (ev, data) => Promise.all((handlers[ev] || []).map((fn) => fn(data))),
    emit(ev, data) {
      if (socket.connected && !socket.heartbeatOk && !socket.closing) {
        socket.closing = true;
        queueMicrotask(() => {
          Object.assign(socket, { connected: false, closing: false, heartbeatOk: true });
          socket.fire('disconnect');
        });
      }
      if (!socket.connected || socket.closing) socket.buffer.push([ev, data]);
      else server.receive(ev, data);
    },
    connect() {},
    disconnect() {},
    async reconnect() {
      socket.connected = true;
      for (const [ev, data] of socket.buffer.splice(0)) server.receive(ev, data);
      await socket.fire('connect');
    },
  };
  return socket;
}

// The app with #general open and drawn up to message 100, all read.
async function makeApp({ desktop = false } = {}) {
  const doc = makeDocument();
  doc.hidden = false;
  doc.focused = true;
  doc.hasFocus = () => doc.focused;
  doc.createDocumentFragment = () => doc.createElement('#fragment');
  doc.querySelector = (sel) => doc.body.querySelector(sel);
  doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
  for (const id of ['status-server-text', 'status-ping']) {
    const el = doc.createElement('span');
    el.id = id;
    doc.body.appendChild(el);
  }
  const feed = doc.createElement('div');
  feed.id = 'messages';
  doc.body.appendChild(feed);
  Object.defineProperty(feed, 'innerHTML', { get: () => '', set: (v) => { if (v === '') feed.replaceChildren(); } });
  feed.style.removeProperty = () => {};
  // At the bottom of the feed until a test scrolls it up.
  Object.assign(feed, { scrollHeight: 4000, clientHeight: 500, scrollTop: 3500 });
  global.document = doc;

  const win = {
    listeners: {},
    addEventListener(type, fn) { (win.listeners[type] ||= []).push(fn); },
    innerWidth: 1200,
    matchMedia: () => ({ matches: false }),
    // Haven Desktop keeps the page visible while its window is in the
    // background and says whether the page follows the window's focus.
    havenDesktop: desktop ? { pageFocusFollowsWindow: true } : undefined,
  };
  global.window = win;

  const server = makeServer();
  const socket = makeSocket(server);
  // As _createMessageEl does, only a stored message carries its id.
  const message = (m) => {
    const el = doc.createElement('div');
    el.className = 'message';
    if (Number.isInteger(m.id) && m.id > 0) el.setAttribute('data-msg-id', m.id);
    return el;
  };
  const base = {
    ...(await load('app-messages.js')),
    ...(await load('app-socket-channels.js')),
    ...(await load('app-socket.js')),
    ...(await load('app-channel-unread.js')),
    ...(await load('app-unread-bar.js')),
    switchChannel: (await load('app-channels.js')).switchChannel,
    // Sends mark-read and clears the count 500 ms after it is called.
    _markRead: (await load('app-platform.js'))._markRead,
    user: { id: 1, username: 'me' },
    // Fresh each time: the new-message handler keeps the newest id on them.
    channels: [{ ...GENERAL }, { ...OTHER }],
    currentChannel: GENERAL.code,
    unreadCounts: { [GENERAL.code]: 0 },
    socket,
    voice: null,
    notifications: { enabled: false, play() {}, speak() {} },
    _firstUnseenId: null,
    _awayReadId: null,
    _newestMsgId: null,
    _noMoreFuture: true,
    _suppressCoupleCheck: false,
    _desktopBadgeFocusBound: false,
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
    _channelPersonas: new Map(),
    _mutedChannelList: () => [],
    _createMessageEl: message,
    _getMessagesParams: (code) => ({ code }),
    _pingSend() { this.socket.emit('ping-check'); },
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  // As app.js does: the socket listeners first (the tab-return and focus
  // handlers, then the message handlers and the feed's scroll handlers),
  // the unread resync after them.
  base._setupSocketListeners.call(app);
  base._resyncDesktopBadgeOnFocus.call(app);
  // The channel-read handler of app-socket-events.js, as far as unread goes.
  socket.on('channel-read', (data) => app._applyChannelRead(data.channelCode, data.messageId));
  server.onRead = (data) => queueMicrotask(() => socket.fire('channel-read', { channelCode: data.code, messageId: data.messageId }));
  await socket.fire('message-history', { channelCode: GENERAL.code, messages: server.history, lastReadMessageId: 100 });

  // The browser runs an event's listeners in the order they were added and
  // runs the microtasks after each one.
  const dispatch = async (listeners, type) => {
    for (const fn of [...(listeners[type] || [])]) { fn({ type }); await settle(); }
  };
  const hideTab = () => { doc.hidden = true; doc.focused = false; return dispatch(doc.listeners, 'visibilitychange'); };
  // A tab shown again gets visibilitychange, then focus.
  const showTab = async () => {
    doc.hidden = false;
    await dispatch(doc.listeners, 'visibilitychange');
    doc.focused = true;
    await dispatch(win.listeners, 'focus');
  };
  const blurWindow = () => { doc.focused = false; };
  const focusWindow = () => { doc.focused = true; return dispatch(win.listeners, 'focus'); };
  // A message posted to the channel. A socket that is up delivers it, and on
  // a page being drawn, the append scrolls the feed, whose scroll event the
  // feed's scroll handler gets.
  const post = async (m) => {
    server.history.push(m);
    if (!socket.connected || !socket.heartbeatOk) return;
    await socket.fire('new-message', { channelCode: app.currentChannel, message: m });
    if (!doc.hidden) feed.dispatch('scroll');
  };
  const reply = () => Promise.all(server.replies.splice(0).map((data) => socket.fire('message-history', data)));
  // The connection drops and comes back, and the channel's history with it.
  const reconnect = async () => {
    socket.connected = false;
    await socket.fire('disconnect');
    await socket.reconnect();
    await reply();
  };
  const ids = () => feed.children.map((el) => (el.id === 'new-messages-divider' ? 'NEW' : Number(el.getAttribute('data-msg-id'))));
  const sent = () => server.received.splice(0).map(([ev, data]) => (ev === 'mark-read' ? `mark-read ${data.messageId}` : ev));
  const frames = () => { const pending = global.frames.splice(0); pending.forEach((fn) => fn()); };
  return { app, doc, feed, server, socket, hideTab, showTab, blurWindow, focusWindow, post, reply, reconnect, ids, sent, frames };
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

test('a tab shown again draws the line above the first message that came while it was hidden, then marks the channel read', async () => {
  const { app, post, hideTab, showTab, ids, sent } = await makeApp();
  await hideTab();
  sent();
  await post(msg(101));
  await post(msg(102));
  await post(msg(103));
  // Nothing is read or drawn while the tab is hidden.
  assert.deepEqual(sent(), []);
  assert.equal(app.unreadCounts.general1, 3);
  assert.equal(ids().includes('NEW'), false);

  await showTab();
  assert.deepEqual(ids().slice(-6), [99, 100, 'NEW', 101, 102, 103]);
  assert.equal(app.unreadCounts.general1, 0);
  // The tab-return handler runs first (its probe and the two list requests),
  // the unread resync after it; the focus that follows sends nothing more.
  assert.deepEqual(sent(), ['visibility-change', 'ping-check', 'request-online-users', 'request-voice-users', 'mark-read 103']);
});

test('in Haven Desktop a message in the open channel stays unread while the window is in the background, and focus draws the line', async () => {
  const { app, post, blurWindow, focusWindow, ids, sent } = await makeApp({ desktop: true });
  blurWindow();
  await post(msg(101));
  await post(msg(102));
  // The scroll that follows each append reaches the feed's scroll handler,
  // which no longer takes the unfocused window as reading.
  assert.deepEqual(sent(), []);
  assert.equal(app.unreadCounts.general1, 2);
  assert.equal(ids().includes('NEW'), false);

  await focusWindow();
  assert.deepEqual(ids().slice(-5), [99, 100, 'NEW', 101, 102]);
  assert.equal(app.unreadCounts.general1, 0);
  assert.deepEqual(sent(), ['ping-check', 'mark-read 102']);
});

test('the next time away moves the line to the first message of that time', async () => {
  const { post, hideTab, showTab, ids, frames } = await makeApp();
  await hideTab();
  await post(msg(101));
  await showTab();
  frames();
  await post(msg(102));
  await hideTab();
  await post(msg(103));
  await post(msg(104));
  await showTab();
  assert.deepEqual(ids().slice(-6), [100, 101, 102, 'NEW', 103, 104]);
  assert.equal(ids().filter((id) => id === 'NEW').length, 1);
});

test('your own messages from another device do not start the line', async () => {
  const { post, hideTab, showTab, ids } = await makeApp();
  await hideTab();
  await post(msg(101, 1));
  await post(msg(102));
  await showTab();
  assert.deepEqual(ids().slice(-4), [100, 101, 'NEW', 102]);
});

test('coming back scrolled up draws the line at once and leaves the channel unread until the bottom is reached', async () => {
  const { app, feed, post, hideTab, showTab, ids, sent, frames } = await makeApp();
  // Scrolled up into what was already there before going away.
  feed.scrollTop = 1000;
  feed.dispatch('scroll');
  assert.equal(app._coupledToBottom, false);
  await hideTab();
  await post(msg(101));
  await post(msg(102));
  sent();
  await showTab();
  frames();
  assert.deepEqual(ids().slice(-4), [100, 'NEW', 101, 102]);
  assert.equal(app.unreadCounts.general1, 2);
  assert.equal(sent().includes('mark-read 102'), false);

  feed.scrollTop = 3500;
  feed.dispatch('scroll');
  assert.equal(app.unreadCounts.general1, 0);
  assert.deepEqual(sent(), ['mark-read 102']);
  assert.equal(ids().filter((id) => id === 'NEW').length, 1);
});

test('a phone whose socket died in the background keeps the line through the history its reconnect fetches', async () => {
  const { app, server, socket, post, hideTab, showTab, reply, ids, sent } = await makeApp();
  await hideTab();
  await post(msg(101));
  await post(msg(102));
  // The phone froze the page: the server dropped the socket, which still
  // says it is connected, and the next messages are not delivered.
  socket.heartbeatOk = false;
  await post(msg(103));
  await post(msg(104));
  sent();

  // The tab-return handler's first emit closes the socket in a microtask,
  // before the unread resync runs, so the resync's mark-read waits in the
  // buffer.
  await showTab();
  assert.equal(socket.connected, false);
  assert.deepEqual(ids().slice(-4), [100, 'NEW', 101, 102]);
  assert.deepEqual(sent(), []);
  assert.deepEqual(socket.buffer.map(([ev]) => ev).slice(-1), ['mark-read']);

  // The reconnect sends that mark-read before its get-messages, so the server
  // reports the channel read up to 102. The line stays above 101.
  await socket.reconnect();
  const order = sent();
  assert.ok(order.indexOf('mark-read 102') < order.indexOf('get-messages'));
  assert.equal(server.replies[0].lastReadMessageId, 102);
  await reply();
  assert.deepEqual(ids().slice(-6), [100, 'NEW', 101, 102, 103, 104]);
  assert.equal(app._firstUnseenId, null);
});

test('switching channel before the reconnect forgets the line\'s message', async () => {
  const { app, doc, server, socket, post, hideTab, showTab, reply, ids } = await makeApp();
  for (const id of ['channel-header-name', 'channel-code-display', 'copy-code-btn', 'search-toggle-btn',
    'pinned-toggle-btn', 'pinned-panel', 'message-area', 'no-channel-msg', 'status-channel']) {
    const el = doc.createElement('div');
    el.id = id;
    doc.body.appendChild(el);
  }
  await hideTab();
  await post(msg(101));
  socket.heartbeatOk = false;
  await showTab();
  // Drawn, and kept for the history the reconnect would fetch.
  assert.deepEqual(ids().slice(-3), [100, 'NEW', 101]);
  assert.equal(app._firstUnseenId, 101);
  await app.switchChannel(OTHER.code);
  assert.equal(app._firstUnseenId, null);
  // The other channel, read up to 300, draws its own line.
  server.history = range(250, 310);
  server.lastRead = 300;
  await socket.reconnect();
  await reply();
  assert.deepEqual(ids().slice(-12, -9), [300, 'NEW', 301]);
});

test('a channel read on another device while you were away gets no line, then or after a reconnect', async () => {
  const { app, server, post, hideTab, showTab, reconnect, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  // Read on the phone: the server tells each device of the account.
  server.lastRead = 101;
  app._applyChannelRead(GENERAL.code, 101);
  assert.equal(app.unreadCounts.general1, 0);
  // A reconnect while still away draws the channel as the server has it.
  await reconnect();
  assert.equal(ids().includes('NEW'), false);

  await showTab();
  await post(msg(102));
  test.mock.timers.tick(500);
  await reconnect();
  assert.equal(ids().includes('NEW'), false);
  assert.deepEqual(ids().slice(-2), [101, 102]);
  assert.equal(app._coupledToBottom, true);
});

test('a reconnect while you are still away keeps the line above the first message you missed', async () => {
  const { app, post, hideTab, showTab, reconnect, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  // The history the reconnect draws marks the channel read.
  await reconnect();
  test.mock.timers.tick(500);
  assert.equal(app.unreadCounts.general1, 0);
  assert.deepEqual(ids().slice(-3), [100, 'NEW', 101]);
  await post(msg(102));
  await showTab();
  assert.deepEqual(ids().slice(-5), [99, 100, 'NEW', 101, 102]);
});

test('a second reconnect while you are still away keeps the line where the first one drew it', async () => {
  const { app, server, post, hideTab, showTab, reconnect, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  await reconnect();
  // That history marked the channel read up to 101.
  test.mock.timers.tick(500);
  assert.equal(server.lastRead, 101);
  await post(msg(102));
  await reconnect();
  assert.deepEqual(ids().slice(-4), [100, 'NEW', 101, 102]);
  assert.equal(app._firstUnseenId, 101);
  await showTab();
  assert.deepEqual(ids().slice(-4), [100, 'NEW', 101, 102]);
});

test('messages fetched by a reconnect while you are away keep their line, which is forgotten once you are back', async () => {
  const { app, socket, post, hideTab, showTab, reconnect, ids } = await makeApp();
  await hideTab();
  // Down while hidden: these reach the server, not the page.
  socket.connected = false;
  await post(msg(101));
  await post(msg(102));
  await reconnect();
  test.mock.timers.tick(500);
  await post(msg(103));
  await showTab();
  assert.deepEqual(ids().slice(-5), [100, 'NEW', 101, 102, 103]);
  assert.equal(app._firstUnseenId, null);

  // Read up to 104 here, so the next history has no line.
  await post(msg(104));
  test.mock.timers.tick(500);
  await reconnect();
  assert.equal(ids().includes('NEW'), false);
});

test('back after a reconnect drew the line, with nothing new since, the line is forgotten', async () => {
  const { app, post, hideTab, showTab, reconnect, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  await reconnect();
  test.mock.timers.tick(500);
  await showTab();
  assert.deepEqual(ids().slice(-3), [100, 'NEW', 101]);
  assert.equal(app._firstUnseenId, null);
  await post(msg(102));
  test.mock.timers.tick(500);
  await reconnect();
  assert.equal(ids().includes('NEW'), false);
});

test('a mark-read timer from before you looked away that clears the count does not cost the line', async () => {
  const { app, post, hideTab, showTab, ids } = await makeApp();
  // Read as it arrives: marked read 500 ms later.
  await post(msg(101));
  await hideTab();
  await post(msg(102));
  // That timer fires after 102 came in and zeroes the whole count.
  test.mock.timers.tick(500);
  assert.equal(app.unreadCounts.general1, 0);
  await showTab();
  assert.deepEqual(ids().slice(-4), [100, 101, 'NEW', 102]);
});

test('a read on another device after that timer cleared the count still gets no line', async () => {
  const { app, server, post, hideTab, showTab, ids } = await makeApp();
  await post(msg(101));
  await hideTab();
  await post(msg(102));
  test.mock.timers.tick(500);
  // Read up to 102 on the phone: the server tells each device of the account.
  server.lastRead = 102;
  app._applyChannelRead(GENERAL.code, 102);
  await showTab();
  assert.equal(ids().includes('NEW'), false);
});

test('a phone frozen in the background, read on another device meanwhile, drops the line once its reconnect fetches the channel', async () => {
  const { app, server, socket, post, hideTab, showTab, reply, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  socket.heartbeatOk = false;
  await post(msg(102));
  await post(msg(103));
  // Read up to 103 on the desktop. Its channel-read cannot reach the phone.
  server.lastRead = 103;

  // The line is drawn from what is on screen: the phone cannot know yet.
  await showTab();
  assert.deepEqual(ids().slice(-3), [100, 'NEW', 101]);
  // Its own mark-read reaches no further than 101, so the server's 103 wins.
  await socket.reconnect();
  assert.equal(server.replies[0].lastReadMessageId, 103);
  await reply();
  assert.equal(ids().includes('NEW'), false);
  assert.deepEqual(ids().slice(-3), [101, 102, 103]);
  assert.equal(app._firstUnseenId, null);
});

test('a reconnect while you are still away goes by a read on another device that the dropped socket missed', async () => {
  const { app, server, socket, post, hideTab, showTab, reconnect, ids } = await makeApp();
  await hideTab();
  await post(msg(101));
  socket.connected = false;
  await post(msg(102));
  server.lastRead = 102;
  await reconnect();
  assert.equal(ids().includes('NEW'), false);
  assert.equal(app._firstUnseenId, null);
  await showTab();
  assert.equal(ids().includes('NEW'), false);
});

test('Haven Desktop waking unfocused from sleep goes by a read on the phone of messages it had already shown', async () => {
  const { app, server, socket, post, blurWindow, focusWindow, reconnect, ids } = await makeApp({ desktop: true });
  blurWindow();
  await post(msg(101));
  await post(msg(102));
  // The laptop sleeps, and the phone reads both.
  socket.connected = false;
  server.lastRead = 102;
  await reconnect();
  assert.equal(ids().includes('NEW'), false);
  assert.equal(app._firstUnseenId, null);
  await focusWindow();
  assert.equal(ids().includes('NEW'), false);
});

test('a notice with no stored id before the first message you missed leaves the line to that message', async () => {
  const { app, socket, post, hideTab, showTab, ids } = await makeApp();
  await hideTab();
  // A kick notice (id 0) and a bot's message for you alone (a negative id).
  await socket.fire('new-message', { channelCode: GENERAL.code, message: { id: 0, user_id: 0, content: 'x was kicked', system: true } });
  await socket.fire('new-message', { channelCode: GENERAL.code, message: { id: -5, user_id: 3, content: 'only you', bot: true, ephemeral: true } });
  await post(msg(101));
  await post(msg(102));
  assert.equal(app.unreadCounts.general1, 4);
  await showTab();
  assert.deepEqual(ids().slice(-6), [100, 0, 0, 'NEW', 101, 102]);
});
