'use strict';
// A channel opens on its newest 80 messages. With more unread than that, the
// last message read was not on the page: no NEW MESSAGES line, the view at the
// bottom, and opening the channel had already marked it read. Now the server
// says how many are unread, which is the first and since when, and a bar over
// the feed offers a jump back to that message, with the line drawn before it.
// These run the real message-history handler, feed rendering, bar, channel and
// DM menus and channel switch against a stand-in DOM.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { FakeElement, makeDocument } = require('./fakeDom');
const HavenMessageLinks = require('../public/js/message-links.js');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

// What the feed code uses beyond fakeDom. A fragment hands its children over.
const appendChild = FakeElement.prototype.appendChild;
FakeElement.prototype.appendChild = function (child) {
  if (child.tagName !== '#fragment') return appendChild.call(this, child);
  [...child.childNodes].forEach((n) => appendChild.call(this, n));
  return child;
};
let scrolled = [];
FakeElement.prototype.scrollIntoView = function () { scrolled.push(this); };
FakeElement.prototype.insertBefore = function (node, ref) {
  if (node.parentNode) node.parentNode.removeChild(node);
  node.parentNode = this;
  const i = ref ? this.childNodes.indexOf(ref) : -1;
  if (i < 0) this.childNodes.push(node); else this.childNodes.splice(i, 0, node);
  return node;
};
FakeElement.prototype.before = function (node) { this.parentNode.insertBefore(node, this); };

const GENERAL = { code: 'general1', name: 'general' };
const OTHER = { code: 'other001', name: 'other' };
const DM = { code: 'dm000001', is_dm: 1, dm_target: { id: 7, username: 'bob' } };
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i, user_id: 2, content: `m${from + i}` }));

// The app with a channel open. rects says where a message sits on screen (the
// feed's own top is at 100); a message not listed is far above it.
async function makeApp({ channel = GENERAL, calendar = false } = {}) {
  const doc = makeDocument();
  doc.createDocumentFragment = () => doc.createElement('#fragment');
  const area = doc.createElement('div');
  area.id = 'message-area';
  const feed = doc.createElement('div');
  feed.id = 'messages';
  area.appendChild(feed);
  doc.body.appendChild(area);
  Object.defineProperty(feed, 'innerHTML', { get: () => '', set: (v) => { if (v === '') feed.replaceChildren(); } });
  feed.style.removeProperty = () => {};
  feed.getBoundingClientRect = () => ({ top: 100, bottom: 600 });
  // "#id rest" looks inside that element; fakeDom matches one selector part.
  doc.querySelector = (sel) => {
    const inside = sel.match(/^#([\w-]+) (.+)$/);
    return inside ? doc.getElementById(inside[1])?.querySelector(inside[2]) || null : doc.body.querySelector(sel);
  };
  doc.querySelectorAll = (sel) => doc.body.querySelectorAll(sel);
  global.document = doc;

  const rects = {};
  const message = (msg) => {
    const el = doc.createElement('div');
    el.className = 'message';
    el.setAttribute('data-msg-id', msg.id);
    el.getBoundingClientRect = () => rects[msg.id] || { top: -1000, bottom: -950 };
    return el;
  };

  const handlers = {};
  const emitted = [];
  const calls = [];
  const socket = {
    on: (ev, fn) => { (handlers[ev] ||= []).push(fn); },
    emit: (ev, data, cb) => { emitted.push([ev, data]); if (cb) cb({}); },
  };
  const base = {
    ...(await load('app-messages.js')),
    ...(await load('app-socket-channels.js')),
    ...(await load('app-channel-context.js')),
    // The channel switch alone, not the sidebar and topic bar it draws.
    switchChannel: (await load('app-channels.js')).switchChannel,
    ...(await load('app-unread-bar.js')),
    user: { id: 1 },
    channels: [GENERAL, OTHER, DM],
    currentChannel: channel.code,
    unreadCounts: {},
    socket,
    _dmPublicKeys: { 7: {} },
    _activeDMPip: null,
    _pendingChannelHistoryCode: null,
    _forumLoadingMore: false,
    _forumActive: false,
    _channelView: null,
    _historyBefore: null,
    _historyAfter: null,
    _jumpAsked: null,
    _jumpTargetId: null,
    _unreadMark: null,
    _unreadJump: null,
    _ctxMenuEl: null,
    _ctxMenuChannel: null,
    _pendingE2ENotice: null,
    // The feed's own scroll handlers (coupling, paging) stay out of these tests.
    _suppressCoupleCheck: true,
    _channelPersonas: new Map(),
    _isCalendarChannel: () => calendar,
    _renderCalendar() { this._channelView = 'calendar'; },
    _createMessageEl: message,
    _formatTime: (when) => `at ${when}`,
    _openThread: (id) => calls.push(['thread', id]),
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  base._listenChannelsAndMessages.call(app);
  base._setupUnreadBar.call(app);

  const history = (data) => Promise.all(handlers['message-history'].map((h) => h({ channelCode: app.currentChannel, ...data })));
  const ids = () => feed.children.map((el) => (el.id === 'new-messages-divider' ? 'NEW' : Number(el.getAttribute('data-msg-id'))));
  const bar = () => doc.getElementById('unread-bar');
  const jumps = () => emitted.filter(([ev, data]) => ev === 'get-messages' && data?.around !== undefined).map(([, data]) => data);
  const scrolledTo = () => scrolled.map((el) => (el.id === 'new-messages-divider' ? 'NEW' : Number(el.getAttribute('data-msg-id'))));
  // Older messages paged in above the first page, as scrolling up does.
  const pageIn = (list) => [...list].reverse().forEach((m) => feed.insertBefore(message(m), feed.firstChild));
  return { app, doc, area, feed, rects, emitted, calls, history, ids, bar, jumps, scrolledTo, pageIn };
}

// What switchChannel draws into besides the feed.
function addChannelChrome(doc) {
  global.window = { innerWidth: 1200, matchMedia: () => ({ matches: false }) };
  for (const id of ['channel-header-name', 'channel-code-display', 'copy-code-btn', 'search-toggle-btn',
    'pinned-toggle-btn', 'pinned-panel', 'no-channel-msg', 'status-channel']) {
    const el = doc.createElement('div');
    el.id = id;
    doc.body.appendChild(el);
  }
}

// The newest 80 messages of a channel last read at message 20.
const FIRST_PAGE = { messages: range(101, 180), lastReadMessageId: 20, unreadCount: 160, unreadFirstId: 21, unreadSince: '2026-12-01T09:30:00.000Z' };

test.beforeEach(() => {
  scrolled = [];
  global.t = (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key);
  // app.html loads message-links.js as a global, which says when a jump
  // opens a thread.
  global.window = { HavenMessageLinks };
  global.HavenMessageLinks = HavenMessageLinks;
  global.requestAnimationFrame = () => {};
  test.mock.timers.enable({ apis: ['setTimeout'] });
});
test.afterEach(() => {
  test.mock.timers.reset();
  for (const name of ['t', 'document', 'window', 'HavenMessageLinks', 'requestAnimationFrame']) delete global[name];
});

test('a channel opened with more unread than its first page offers a jump back, which lands on the first unread message with the line before it', async () => {
  const { area, feed, history, ids, bar, jumps, scrolledTo } = await makeApp();
  await history(FIRST_PAGE);

  // The bar sits over the feed and says how many and since when.
  assert.ok(bar());
  assert.equal(area.children.indexOf(bar()), area.children.indexOf(feed) - 1);
  assert.equal(bar().querySelector('.unread-bar-jump').children[0].textContent,
    'messages.unread_bar_other {"count":160,"time":"at 2026-12-01T09:30:00.000Z"}');
  assert.equal(bar().querySelector('.unread-bar-jump-label').textContent, 'messages.unread_bar_jump');
  assert.equal(bar().querySelector('.unread-bar-close').getAttribute('aria-label'), 'messages.unread_bar_mark_read');
  assert.equal(ids().includes('NEW'), false);

  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), [{ code: 'general1', around: 21 }]);
  assert.equal(bar(), null);

  // By the time the page around it comes back, the visit has marked the
  // channel read: the line still goes before message 21.
  await history({ messages: range(1, 60), lastReadMessageId: 180, around: 21 });
  assert.deepEqual(ids().slice(18, 23), [19, 20, 'NEW', 21, 22]);
  assert.deepEqual(scrolledTo(), [21]);
});

test('with the first unread message gone by the time of the jump, it lands on the next one', async () => {
  const { history, ids, bar, scrolledTo } = await makeApp();
  await history(FIRST_PAGE);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  await history({ messages: range(1, 60).filter((m) => m.id !== 21), lastReadMessageId: 180, around: 21 });
  assert.deepEqual(ids().slice(18, 22), [19, 20, 'NEW', 22]);
  assert.deepEqual(scrolledTo(), [22]);
});

test('a jump back to unread opens no thread, though the message has moved into one since', async () => {
  const { calls, history, ids, bar } = await makeApp();
  await history(FIRST_PAGE);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  // The server centres the page on the thread's parent and names the reply.
  const page = range(1, 46).filter((m) => m.id !== 21);
  await history({ messages: page, lastReadMessageId: 180, around: 5, threadReply: { parentId: 5, messageId: 21 } });
  assert.deepEqual(calls, []);
  assert.deepEqual(ids().slice(19, 22), [20, 'NEW', 22]);
});

test('a jump back to unread opens no thread either when the page around the thread stops short of the unread messages', async () => {
  const { app, calls, history, ids, bar, jumps, scrolledTo } = await makeApp();
  await history({ messages: range(5101, 5180), lastReadMessageId: 4999, unreadCount: 180, unreadFirstId: 5000, unreadSince: '2026-12-01T09:30:00.000Z' });
  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), [{ code: 'general1', around: 5000 }]);
  // Message 5000 went into a thread under message 5, with more than the
  // page's 40 channel messages after 5: none of the unread ones come back.
  await history({ messages: range(1, 45), lastReadMessageId: 5180, around: 5, threadReply: { parentId: 5, messageId: 5000 } });
  assert.deepEqual(calls, []);
  assert.equal(ids().includes('NEW'), false);
  assert.deepEqual(scrolledTo(), []);
  assert.equal(app._jumpTargetId, null);
});

test('a jump back to unread that another jump overtook leaves later jumps to that message alone', async () => {
  const { app, calls, history, ids, bar, jumps } = await makeApp();
  await history(FIRST_PAGE);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  // A quote is clicked before the page around message 21 is back. Both
  // pages come back, neither as the answer to the jump back to unread.
  app._jumpToMessage(60);
  await history({ messages: range(1, 60), lastReadMessageId: 180, around: 21 });
  await history({ messages: range(61, 140), lastReadMessageId: 180, around: 60 });
  // A link to message 21, moved into a thread since, opens that thread.
  app._jumpToMessage(21);
  assert.deepEqual(jumps().map((j) => j.around), [21, 60, 21]);
  await history({ messages: range(1, 45).filter((m) => m.id !== 21), lastReadMessageId: 180, around: 5, threadReply: { parentId: 5, messageId: 21 } });
  assert.deepEqual(calls, [['thread', 5]]);
  assert.equal(ids().includes('NEW'), false);
});

test('a page loaded again with no count leaves the bar and its jump alone', async () => {
  const { history, bar, jumps } = await makeApp();
  await history(FIRST_PAGE);
  // A key arriving for a DM, say, asks again after the visit marked it read.
  await history({ messages: range(101, 180), lastReadMessageId: 180 });
  assert.match(bar().textContent, /"count":160/);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), [{ code: 'general1', around: 21 }]);
});

test('coming back to a channel left open, after a reconnect, offers the jump back to what came in meanwhile', async () => {
  const { history, bar, jumps } = await makeApp();
  // Opened caught up: no bar.
  await history({ messages: range(101, 180), lastReadMessageId: 180 });
  assert.equal(bar(), null);
  // The laptop slept and 200 messages came. The reconnect asks for the
  // newest page without opening the channel again.
  await history({ messages: range(301, 380), lastReadMessageId: 180, unreadCount: 200, unreadFirstId: 181, unreadSince: '2026-12-02T08:00:00.000Z' });
  assert.match(bar().textContent, /"count":200/);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), [{ code: 'general1', around: 181 }]);
});

test('a page that holds the last message read shows the line there and no bar', async () => {
  const { history, ids, bar } = await makeApp();
  await history({ messages: range(1, 80), lastReadMessageId: 20 });
  assert.equal(bar(), null);
  assert.equal(ids()[20], 'NEW');
});

test('one unread message reads in the singular, and more than the server counts reads 1000+', async () => {
  let r = await makeApp();
  await r.history({ ...FIRST_PAGE, unreadCount: 1 });
  assert.match(r.bar().textContent, /^messages\.unread_bar_one \{"count":1,/);
  r = await makeApp();
  await r.history({ ...FIRST_PAGE, unreadCount: 1000 });
  assert.match(r.bar().textContent, /^messages\.unread_bar_other \{"count":"1000\+",/);
});

test('a DM offers the jump back too', async () => {
  const { history, ids, bar, jumps } = await makeApp({ channel: DM });
  await history(FIRST_PAGE);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), [{ code: 'dm000001', around: 21 }]);
  await history({ messages: range(1, 60), lastReadMessageId: 180, around: 21 });
  assert.equal(ids()[20], 'NEW');
});

test('a calendar, which shows its month and no feed, shows no bar', async () => {
  const { history, bar } = await makeApp({ calendar: true });
  await history(FIRST_PAGE);
  assert.equal(bar(), null);
});

test('with the first unread message already loaded, Jump scrolls to it and draws the line there', async () => {
  const { feed, history, ids, bar, jumps, pageIn } = await makeApp();
  await history(FIRST_PAGE);
  pageIn(range(21, 100));
  pageIn(range(1, 20));
  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), []);
  assert.equal(bar(), null);
  assert.deepEqual(ids().slice(18, 23), [19, 20, 'NEW', 21, 22]);
  assert.ok(feed.querySelector('[data-msg-id="21"]').classList.contains('highlight-flash'));
});

test('scrolling up to the first unread message takes the bar away and draws the line before it, the last one read deleted or not', async () => {
  for (const lastRead of ['kept', 'deleted']) {
    const { feed, rects, history, ids, bar, pageIn } = await makeApp();
    await history(FIRST_PAGE);
    pageIn(range(21, 100));
    pageIn(range(1, 20).filter((m) => lastRead === 'kept' || m.id !== 20));
    // Loaded, but its top is still above the top of the feed.
    rects[21] = { top: 60, bottom: 110 };
    feed.dispatch('scroll');
    assert.ok(bar(), lastRead);
    assert.equal(ids().includes('NEW'), false, lastRead);
    rects[21] = { top: 100, bottom: 150 };
    feed.dispatch('scroll');
    assert.equal(bar(), null, lastRead);
    const line = ids().indexOf('NEW');
    assert.deepEqual(ids().slice(line - 1, line + 2), [lastRead === 'kept' ? 20 : 19, 'NEW', 21], lastRead);
  }
});

test('the bar\'s mark as read takes it away: a page loaded again with no count does not bring it back, and reaching the first unread message draws no line', async () => {
  const { app, feed, rects, history, ids, bar, pageIn } = await makeApp();
  await history(FIRST_PAGE);
  bar().querySelector('.unread-bar-close').dispatch('click');
  assert.equal(bar(), null);
  assert.equal(app._unreadMark, null);
  // It does not come back with the page loaded again, and reaching the first
  // unread message draws no line.
  await history({ messages: range(101, 180), lastReadMessageId: 180 });
  assert.equal(bar(), null);
  pageIn(range(1, 100));
  rects[21] = { top: 120, bottom: 170 };
  feed.dispatch('scroll');
  assert.equal(ids().includes('NEW'), false);
});

test('marking the DM read, or everything read, from a menu takes the bar away', async () => {
  for (const action of ['dm-mark-read', 'mark-all-read']) {
    const { app, doc, history, bar } = await makeApp({ channel: DM });
    const menu = doc.createElement('div');
    menu.id = 'dm-ctx-menu';
    const button = doc.createElement('button');
    button.setAttribute('data-action', action);
    menu.appendChild(button);
    doc.body.appendChild(menu);
    app._initDmContextMenu();
    await history(FIRST_PAGE);
    assert.ok(bar());
    // As _openDmCtxMenu does for the DM picked.
    app._dmCtxMenuCode = DM.code;
    button.dispatch('click');
    assert.equal(bar(), null, action);
    assert.equal(app._unreadMark, null, action);
  }
});

test('marking the open channel read from its menu takes the bar away', async () => {
  const { app, doc, history, bar } = await makeApp();
  const menu = doc.createElement('div');
  menu.id = 'channel-ctx-menu';
  const button = doc.createElement('button');
  button.setAttribute('data-action', 'mark-read');
  menu.appendChild(button);
  doc.body.appendChild(menu);
  // The menu is bound with the rest of the sidebar, here all blanks.
  const byId = doc.getElementById;
  doc.getElementById = (id) => byId.call(doc, id) || doc.createElement('div');
  (await load('app-channel-menu.js'))._bindChannelMenu.call(app);
  doc.getElementById = byId;
  await history(FIRST_PAGE);
  assert.ok(bar());
  // As _openChannelCtxMenu does for the channel picked.
  app._ctxMenuChannel = GENERAL.code;
  button.dispatch('click');
  assert.equal(bar(), null);
  assert.equal(app._unreadMark, null);
});

test('switching channel takes the bar away, and the next channel offers its own', async () => {
  const { app, doc, emitted, history, bar, jumps } = await makeApp();
  addChannelChrome(doc);
  app.channels = [GENERAL, { ...OTHER, latestMessageId: 180 }, DM];
  await history(FIRST_PAGE);
  assert.ok(bar());
  await app.switchChannel(OTHER.code);
  assert.equal(bar(), null);
  assert.equal(app._unreadMark, null);
  // The history is asked for before the visit marks the channel read, so the
  // server counts from the read position as it was.
  assert.deepEqual(emitted.map(([ev]) => ev).filter((ev) => ev === 'get-messages' || ev === 'mark-read'),
    ['get-messages', 'mark-read']);
  await history({ ...FIRST_PAGE, unreadCount: 90, unreadFirstId: 55 });
  assert.match(bar().textContent, /"count":90/);
  bar().querySelector('.unread-bar-jump').dispatch('click');
  assert.deepEqual(jumps(), [{ code: 'other001', around: 55 }]);
});

test('a DM page still being decrypted when you switch channel puts up no bar over the next one', async () => {
  const { app, doc, history, bar } = await makeApp({ channel: DM });
  addChannelChrome(doc);
  // The DM's newest page is still being decrypted, as while a group DM's keys
  // are fetched, when you switch to general.
  let decrypted;
  app._decryptMessages = () => new Promise((resolve) => { decrypted = resolve; });
  const dmPage = history(FIRST_PAGE);
  await app.switchChannel(GENERAL.code);
  delete app._decryptMessages;
  decrypted();
  await dmPage;
  await history({ messages: range(201, 280), lastReadMessageId: 280 });
  assert.equal(bar(), null);
  assert.equal(app._unreadMark, null);
});
