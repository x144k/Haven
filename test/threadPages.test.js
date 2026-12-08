'use strict';

// A thread opens on its newest replies, a page at a time, and the panel
// fetches older pages as the reader scrolls back. Sending every reply at
// once grew without bound, and past 32,766 replies its IN (?, ...) lists
// went over SQLite's limit on bound values, so the thread never opened.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-thread-pages-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'thread-pages-test-secret';
delete process.env.HAVEN_DATABASE_URL;
const database = require('../src/database');
const db = database.initDatabase();
const permissions = require('../src/socketHandlers/permissions')(db);

const alice = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run('alice', 'fixture').lastInsertRowid;
const room = db.prepare('INSERT INTO channels (name, code) VALUES (?, ?)').run('room', 'a1b2c3d4').lastInsertRowid;
db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(room, alice);
// A blog forum (#5742): every reply alice writes in her own topic is one
// more picture of the post, with votes of its own (#5784).
const gallery = db.prepare('INSERT INTO channels (name, code, is_forum, forum_blog) VALUES (?, ?, 1, 1)').run('gallery', 'e5f6a7b8').lastInsertRowid;
db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(gallery, alice);
const post = db.prepare('INSERT INTO messages (channel_id, user_id, content, thread_id) VALUES (?, ?, ?, ?)');
function thread(replies, channel = room) {
  const parent = post.run(channel, alice, 'topic', null).lastInsertRowid;
  const ids = db.transaction(() => Array.from({ length: replies }, (_, i) => post.run(channel, alice, 'reply ' + i, parent).lastInsertRowid))();
  return { parent, ids };
}

const timers = [];
const nativeInterval = global.setInterval;
function quietly(run) {
  const mock = test.mock.method(global, 'setInterval', (...args) => {
    const timer = nativeInterval(...args);
    timers.push(timer);
    timer.unref();
    return timer;
  });
  try { return run(); } finally { mock.mock.restore(); }
}
const registerMessages = quietly(() => require('../src/socketHandlers/messages'));

// The handler with a stand-in socket: what it emits is kept, and a second
// device of the same account hears the thread-read events.
function connect() {
  const handlers = {};
  const emitted = [];
  const otherDevice = [];
  const socket = {
    user: { id: alice, username: 'alice', displayName: 'alice', isAdmin: false },
    handshake: { address: '127.0.0.1', headers: {} },
    on: (event, fn) => { handlers[event] = fn; },
    emit: (event, data) => emitted.push([event, data]),
    join() {}, leave() {},
    to: () => ({ emit() {} }),
  };
  const other = { user: { id: alice }, emit: (event, data) => otherDevice.push([event, data]) };
  const ctx = {
    io: { sockets: { sockets: new Map([['self', socket], ['other', other]]) }, to: () => ({ emit() {} }) },
    db,
    state: { channelUsers: new Map(), voiceUsers: new Map(), slowModeTracker: new Map() },
    ...permissions,
    automod: { newAccountWaitMinutes: () => 0 },
    floodCheck: () => false, touchVoiceActivity: () => {}, enforceAutomod: () => false,
    parseFerryTarget: () => null, ferryRelay: () => {}, ferryRelayReply: () => {},
    sendPushNotifications: () => {}, fireWebhookCallbacks: () => {}, processSlashCommand: () => null,
  };
  quietly(() => registerMessages(socket, ctx));
  const open = (data) => {
    emitted.length = 0;
    handlers['get-thread-messages'](data);
    const sent = emitted.filter(([event]) => event === 'thread-messages').map(([, payload]) => payload);
    assert.equal(sent.length, 1, 'one thread-messages reply');
    return sent[0];
  };
  return { open, otherDevice };
}

test.after(() => {
  for (const timer of timers) clearInterval(timer);
  try { db.close(); } catch { /* already closed */ }
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('a thread opens on its newest 200 replies and the rest come back a page older', () => {
  const { parent, ids } = thread(250);
  const { open, otherDevice } = connect();

  const first = open({ parentId: parent });
  assert.deepEqual(first.messages.map(m => m.id), ids.slice(50));
  assert.equal(first.hasMore, true);
  assert.equal(first.before, null);
  assert.equal(otherDevice.filter(([event]) => event === 'thread-read').length, 1, 'opening marks the thread read on the other device');

  const older = open({ parentId: parent, before: first.messages[0].id });
  assert.deepEqual(older.messages.map(m => m.id), ids.slice(0, 50));
  assert.equal(older.hasMore, false);
  assert.equal(older.before, first.messages[0].id);
  assert.equal(otherDevice.filter(([event]) => event === 'thread-read').length, 1, 'an older page marks nothing');
});

test('a thread with more replies than SQLite takes bound values still opens', () => {
  const { parent, ids } = thread(32767);
  const { open } = connect();
  const first = open({ parentId: parent });
  assert.equal(first.messages.length, 200);
  assert.equal(first.messages.at(-1).id, ids.at(-1));
  assert.equal(first.hasMore, true);
});

test('replies imported after newer ones, with their older times, page in the order shown, each once', () => {
  // Say the newest 150 replies were posted here first, and the thread's
  // earlier history was imported from Discord later on.
  const parent = post.run(room, alice, 'topic', null).lastInsertRowid;
  const at = (i) => `2026-01-01 ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`;
  const reply = db.prepare('INSERT INTO messages (channel_id, user_id, content, thread_id, created_at) VALUES (?, ?, ?, ?, ?)');
  const write = (from, to) => db.transaction(() => Array.from({ length: to - from }, (_, i) => reply.run(room, alice, 'reply ' + (from + i), parent, at(from + i)).lastInsertRowid))();
  const live = write(150, 300);
  const imported = write(0, 150);
  const { open } = connect();

  const first = open({ parentId: parent });
  assert.deepEqual(first.messages.map(m => m.id), [...imported.slice(100), ...live]);
  const older = open({ parentId: parent, before: first.messages[0].id });
  assert.deepEqual(older.messages.map(m => m.id), imported.slice(0, 100));
  assert.equal(older.hasMore, false);
});

test('scrolling back still works once the oldest reply shown is deleted', () => {
  const { parent, ids } = thread(250);
  const { open } = connect();
  const first = open({ parentId: parent });
  db.prepare('DELETE FROM messages WHERE id = ?').run(first.messages[0].id);
  const older = open({ parentId: parent, before: first.messages[0].id });
  assert.deepEqual(older.messages.map(m => m.id), ids.slice(0, 50));
});

test('a blog topic sends the votes of the pictures in each page, and the opening post\'s with the newest', () => {
  const { parent, ids } = thread(250, gallery);
  db.prepare('INSERT INTO forum_votes (message_id, user_id, value) VALUES (?, ?, 1)').run(ids[0], alice);
  const { open } = connect();
  const keys = (votes) => Object.keys(votes).map(Number).sort((a, b) => a - b);

  const first = open({ parentId: parent });
  assert.equal(first.blog, true);
  assert.deepEqual(keys(first.pieceVotes), [parent, ...ids.slice(50)]);
  const older = open({ parentId: parent, before: first.messages[0].id });
  assert.deepEqual(keys(older.pieceVotes), ids.slice(0, 50));
  assert.deepEqual(older.pieceVotes[ids[0]], { likes: 1, dislikes: 0, mine: 1 });
});

test('a blog topic with more pictures than SQLite takes bound values still opens', () => {
  const { parent } = thread(32766, gallery);
  const { open } = connect();
  const first = open({ parentId: parent });
  assert.equal(first.messages.length, 200);
  assert.equal(Object.keys(first.pieceVotes).length, 201, 'the newest 200 pictures and the opening post');
});

// ── The panel ───────────────────────────────────────────────────────────

// Just enough of the DOM for the thread box: replies are 20px rows in a box
// whose top edge is at 100px.
class El {
  constructor() { this.className = ''; this.children = []; this.parentElement = null; this.dataset = {}; this.innerHTML = ''; this.scrollTop = 0; this.flashed = false; this.listeners = {}; }
  addEventListener(event, fn) { (this.listeners[event] ||= []).push(fn); }
  get classList() {
    return { contains: c => this.className.split(/\s+/).includes(c), add: () => { this.flashed = true; }, remove() {} };
  }
  get lastElementChild() { return this.children.at(-1) || null; }
  get previousElementSibling() {
    const list = this.parentElement ? this.parentElement.children : [];
    const i = list.indexOf(this);
    return i > 0 ? list[i - 1] : null;
  }
  get isConnected() { return true; }
  get scrollHeight() { return this.children.length * 20; }
  insertBefore(el, ref) {
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(el); else this.children.splice(i, 0, el);
    el.parentElement = this;
    return el;
  }
  appendChild(el) { return this.insertBefore(el, null); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    if (sel === ':scope > .thread-message') return this.children.filter(c => c.classList.contains('thread-message'));
    if (sel === '.thread-topic-body, .thread-message') return this.children.filter(c => c.classList.contains('thread-topic-body') || c.classList.contains('thread-message'));
    const id = /^\[data-msg-id="(\d+)"\]$/.exec(sel);
    if (id) return this.children.filter(c => String(c.dataset.msgId) === id[1]);
    throw new Error('selector not in the fake: ' + sel);
  }
  getBoundingClientRect() {
    if (!this.parentElement) return { top: 100, bottom: 700, height: 600 };
    const box = this.parentElement;
    const top = 100 + 20 * box.children.indexOf(this) - box.scrollTop;
    return { top, bottom: top + 20, height: 20 };
  }
  scrollIntoView() { this.seen = true; }
}

const mod = (f) => pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'modules', f)).href;
async function panel() {
  const Threads = (await import(mod('app-threads.js'))).default;
  const Scroll = (await import(mod('app-thread-scroll.js'))).default;
  const Actions = (await import(mod('app-message-actions.js'))).default;
  const PictureVotes = (await import(mod('app-forum-picture-votes.js'))).default;
  const Votes = (await import(mod('app-forum-votes.js'))).default;
  const box = new El();
  const msgId = (sel) => Number(/data-msg-id="(\d+)"/.exec(sel)[1]);
  // The other lists the click handlers are bound to, and the jump button.
  const elsewhere = { addEventListener() {} };
  const jump = { addEventListener() {}, classList: { toggle() {} } };
  global.document = {
    getElementById: (id) => (id === 'thread-messages' ? box : id === 'thread-jump-latest' ? jump : ['messages', 'dm-pip-messages'].includes(id) ? elsewhere : null),
    createElement: () => new El(),
    querySelector: (sel) => box.children.find(c => Number(c.dataset.msgId) === msgId(sel)) || null,
    addEventListener() {},
  };
  global.t = (k) => k;
  global.requestAnimationFrame = (fn) => fn();
  const emitted = [];
  // Every helper the panel calls and this test does not care about answers
  // undefined; the state it reads is listed here.
  const state = {
    ...Threads, ...Scroll, ...PictureVotes, _bindMessageActions: Actions._bindMessageActions, _forumVotesOf: Votes._forumVotesOf,
    user: { id: 1, isAdmin: false }, socket: { emit: (event, data) => emitted.push([event, data]) },
    currentChannel: 'a1b2c3d4', _activeThreadParent: 7, _forumBlogThread: null, _forumPieceVotes: null,
    _threadJumpTarget: null, _threadJumpPending: null, _threadHasMore: false, _threadOldestId: null, _threadOlderAsked: 0, _threadOlderAt: 0,
  };
  const app = new Proxy(state, { get: (target, key) => (key in target ? target[key] : () => undefined) });
  app._setupThreadScroll();
  const scroll = (top) => { box.scrollTop = top; box.listeners.scroll.forEach(fn => fn()); };
  const page = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({
    id: from + i, user_id: 2, username: 'bob', content: 'reply ' + (from + i), created_at: '2026-01-01T00:00:00Z', reactions: [],
  }));
  const open = (messages, hasMore) => {
    messages.forEach(m => app._appendThreadMessage(m));
    app._threadPaged({ messages, hasMore });
  };
  const shown = () => box.children.map(c => Number(c.dataset.msgId));
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  return { app, box, emitted, page, open, scroll, shown, range };
}

test('scrolling back puts the older page above the replies shown, in order, without moving the reader', async (t) => {
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, box, emitted, page, open, scroll, shown, range } = await panel();
  open(page(251, 300), true);
  scroll(300);
  assert.deepEqual(emitted, [], 'nothing while further down');

  scroll(0);
  scroll(0);
  assert.deepEqual(emitted, [['get-thread-messages', { parentId: 7, before: 251 }]], 'one request for the page before reply 251');

  await app._threadOlderPage({ parentId: 7, before: 251, messages: page(201, 250), hasMore: false });
  assert.deepEqual(shown(), range(201, 300));
  assert.equal(box.scrollTop, 50 * 20, 'reply 251 stays where the reader had it');
  assert.equal(app._threadHasMore, false);

  // A late copy of that page, or another thread's, changes nothing.
  await app._threadOlderPage({ parentId: 7, before: 251, messages: page(1, 50), hasMore: true });
  await app._threadOlderPage({ parentId: 8, before: 201, messages: page(1, 50), hasMore: true });
  assert.deepEqual(shown(), range(201, 300));
});

test('a mention older than the newest page is fetched, then brought into view', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, box, emitted, page, open } = await panel();
  app._threadJumpTarget = 220;
  open(page(251, 300), true);
  app._threadJumpToMention();
  app._threadLoadMore();
  assert.equal(app._threadJumpPending, 220);
  t.mock.timers.tick(250);
  assert.deepEqual(emitted, [['get-thread-messages', { parentId: 7, before: 251 }]]);

  await app._threadOlderPage({ parentId: 7, before: 251, messages: page(201, 250), hasMore: true });
  const el = box.children.find(c => Number(c.dataset.msgId) === 220);
  assert.ok(el.seen && el.flashed, 'the reply is scrolled to and flashed');
  assert.equal(app._threadJumpPending, null);
  t.mock.timers.tick(5000);
  assert.equal(emitted.length, 1, 'nothing more is fetched once it is found');
});

test('clicking a reply line whose reply is older than the newest page fetches back to it, then flashes it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, box, emitted, page, open } = await panel();
  open(page(251, 300), true);
  app._bindMessageActions();
  const banner = { dataset: { replyMsgId: '220' } };
  for (const click of box.listeners.click) await click({ target: { closest: (sel) => (sel === '.reply-banner' ? banner : null) } });
  assert.deepEqual(emitted, [['get-thread-messages', { parentId: 7, before: 251 }]]);

  await app._threadOlderPage({ parentId: 7, before: 251, messages: page(201, 250), hasMore: true });
  const el = box.children.find(c => Number(c.dataset.msgId) === 220);
  assert.ok(el.seen && el.flashed, 'the reply is scrolled to and flashed');
});

test('a blog topic fetches its older pages one at a time, a quarter second apart', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, emitted, page, open } = await panel();
  app._forumBlogThread = 7;
  open(page(401, 600), true);
  app._threadLoadMore();
  assert.deepEqual(emitted, [], 'not straight away');
  t.mock.timers.tick(250);
  assert.deepEqual(emitted, [['get-thread-messages', { parentId: 7, before: 401 }]]);

  await app._threadOlderPage({ parentId: 7, before: 401, messages: page(201, 400), hasMore: true });
  assert.equal(emitted.length, 1);
  t.mock.timers.tick(250);
  assert.deepEqual(emitted.at(-1), ['get-thread-messages', { parentId: 7, before: 201 }]);
});

test('scrolling at the top of a blog topic waits for its next page, and asks again only for one never answered', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, emitted, page, open, scroll } = await panel();
  app._forumBlogThread = 7;
  // A blog topic opens at the top and older pages go in below its body, so
  // the reader stays within the top 200px.
  open(page(401, 600), true);
  app._threadLoadMore();
  scroll(50);
  assert.deepEqual(emitted, [], 'not straight away');
  t.mock.timers.tick(250);
  assert.equal(emitted.length, 1);

  await app._threadOlderPage({ parentId: 7, before: 401, messages: page(201, 400), hasMore: true });
  scroll(40);
  assert.equal(emitted.length, 1, 'scrolling does not skip the wait');
  t.mock.timers.tick(250);
  assert.deepEqual(emitted.at(-1), ['get-thread-messages', { parentId: 7, before: 201 }]);

  // Say the server dropped that one over its flood limit.
  scroll(30);
  assert.equal(emitted.length, 2);
  t.mock.timers.tick(5000);
  scroll(20);
  assert.deepEqual(emitted.slice(2), [['get-thread-messages', { parentId: 7, before: 201 }]], 'asked again once');
});

test('scrolling at the top of a forum topic asks for the next page only a quarter second after the last came in', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, box, emitted, page, open, scroll } = await panel();
  // The topic's first post sits above the replies (app-forum.js), and older
  // pages go in under it, so while it is in view the reader stays at the top.
  const topic = new El();
  topic.className = 'thread-topic-body message-content';
  box.appendChild(topic);
  open(page(401, 600), true);
  scroll(0);
  assert.deepEqual(emitted, [['get-thread-messages', { parentId: 7, before: 401 }]]);

  await app._threadOlderPage({ parentId: 7, before: 401, messages: page(201, 400), hasMore: true });
  assert.equal(box.scrollTop, 0, 'the post holds the view');
  scroll(0);
  t.mock.timers.tick(200);
  scroll(0);
  assert.equal(emitted.length, 1, 'not straight after the page came in');
  t.mock.timers.tick(50);
  scroll(0);
  assert.deepEqual(emitted.slice(1), [['get-thread-messages', { parentId: 7, before: 201 }]]);
});

test('the pictures in an older page of a blog topic come with their votes, and those shown keep theirs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => { delete global.document; delete global.t; delete global.requestAnimationFrame; });
  const { app, page, open } = await panel();
  app._forumBlogThread = { parentId: 7 };
  app._forumPieceVotesLoad({ 7: { likes: 2, dislikes: 0, mine: 1 }, 401: { likes: 1, dislikes: 0, mine: 0 } });
  open(page(401, 600), true);
  // Each picture's bar is painted as it goes in, from the votes known then
  // (app-forum-blog.js).
  const painted = new Map();
  const append = app._appendThreadMessage;
  app._appendThreadMessage = function (msg, opts) {
    painted.set(msg.id, this._forumPieceVotesOf(msg.id));
    return append.call(this, msg, opts);
  };

  await app._threadOlderPage({ parentId: 7, before: 401, messages: page(201, 400), hasMore: true, pieceVotes: { 300: { likes: 3, dislikes: 1, mine: -1 } } });
  assert.deepEqual(painted.get(300), { likes: 3, dislikes: 1, mine: -1 });
  assert.deepEqual(app._forumPieceVotesOf(7), { likes: 2, dislikes: 0, mine: 1 }, 'the opening post keeps its votes');
  assert.deepEqual(app._forumPieceVotesOf(401), { likes: 1, dislikes: 0, mine: 0 });
});

test('an older page of a forum topic sets off no forum recount; opening the topic does', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const Unread = (await import(mod('app-forum-unread.js'))).default;
  const handlers = {};
  const emitted = [];
  const app = { ...Unread, channels: [], socket: { on: (event, fn) => { handlers[event] = fn; }, emit: (event, data) => emitted.push([event, data]) } };
  app._setupForumUnread();
  app.forumUnread = { f1f1f1f1: 0, f2f2f2f2: 1 };

  handlers['thread-messages']({ parentId: 7, before: 201, messages: [] });
  t.mock.timers.tick(1000);
  assert.deepEqual(emitted, []);

  handlers['thread-messages']({ parentId: 7, before: null, messages: [] });
  t.mock.timers.tick(1000);
  assert.deepEqual(emitted.map(([event, data]) => [event, data.code]), [['get-forum-unread', 'f1f1f1f1'], ['get-forum-unread', 'f2f2f2f2']]);
});
