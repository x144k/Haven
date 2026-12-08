'use strict';
// The forum's New Post and Edit window was shown by the stylesheet alone,
// with no inline display. Back in the mobile app skipped it and told the
// shell there was nothing to close; Escape hid it without the modal-dismiss
// it sends to an open modal, so the window stayed in the page, hidden. A
// post refused after that found the hidden window and did not open again.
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
      id, kids, style: { display: '' }, value: '', textContent: '', className: '', innerHTML: '', dataset: {},
      classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
      addEventListener: (type, fn) => { (on[type] ||= []).push(fn); },
      dispatchEvent: (ev) => {
        (on[ev.type] || []).forEach((fn) => fn({ type: ev.type, target: node, currentTarget: node }));
        return true;
      },
      querySelector: (sel) => (kids[sel] ||= el(sel.replace(/^#/, ''))),
      querySelectorAll: () => [],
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
  const inPage = (id) => {
    for (const n of body) {
      if (n.id === id) return n;
      if (n.kids['#' + id]) return n.kids['#' + id];
    }
    return null;
  };
  const data = new Map();
  global.localStorage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)) };
  global.window = {};
  global.t = (k) => k;
  global.getComputedStyle = (n) => ({ zIndex: n.style.zIndex || '100001' });
  global.document = {
    body: { appendChild: (n) => { body.push(n); } },
    createElement: () => el(''),
    getElementById: (id) => inPage(id) || (id.startsWith('forum-post') ? null : (els[id] ||= el(id))),
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.modal-overlay' ? body.filter((n) => n.className === 'modal-overlay') : []),
    addEventListener: (type, fn, capture) => { if (type === 'keydown' && capture !== true) keydown.push(fn); },
    removeEventListener: (type, fn) => { if (keydown.includes(fn)) keydown.splice(keydown.indexOf(fn), 1); },
  };
  const shell = [];
  const sent = [];
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-mobile.js')),
    ...(await load('app-utilities.js')),
    ...(await load('app-drafts.js')),
    ...(await load('app-forum.js')),
    currentChannel: 'ffffffff',
    channels: [],
    user: { id: 7 },
    serverSettings: null,
    notifications: null,
    socket: { on() {}, emit: (ev, d) => sent.push([ev, d]) },
    _drafts: null,
    _forumPostDraft: null,
    _lastEditDraft: null,
    _refusedBox: null,
    _postToShell: (msg) => shell.push(msg.type),
    _escapeHtml: (s) => String(s),
  }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  app._bindAppChrome();
  const press = () => [...keydown].forEach((fn) => fn({ key: 'Escape', target: el(''), preventDefault() {}, stopPropagation() {} }));
  const composers = () => body.filter((n) => n.id === 'forum-post-modal');
  const write = (title, text) => {
    const [overlay] = composers();
    overlay.querySelector('#forum-post-title').value = title;
    overlay.querySelector('#forum-post-body').value = text;
    overlay.dispatchEvent({ type: 'input' });
  };
  return { app, body, shell, sent, press, composers, write };
}

test.afterEach(() => {
  for (const name of ['localStorage', 'window', 't', 'getComputedStyle', 'document']) delete global[name];
});

for (const [how, close] of [
  ['Escape', ({ press }) => press()],
  ['Back in the mobile app', ({ app }) => app._handleMobileBack()],
]) {
  test(`${how} closes the New Post window and keeps what was written as the draft`, async () => {
    const ctx = await setup();
    const { app, shell, composers, write } = ctx;
    app._openForumComposer();
    write('Idea', 'text');
    close(ctx);
    assert.deepEqual(composers(), []);
    assert.deepEqual(shell, [], 'Back does not tell the shell there was nothing to close');
    assert.equal(app._forumDraftGet('ffffffff').title, 'Idea');
  });
}

test('a New Post refused after Escape and a second try opens the window again', async () => {
  const { app, sent, press, composers, write } = await setup();
  app._openForumComposer();
  press();
  app._openForumComposer();
  write('Idea', 'text');
  composers()[0].querySelector('#forum-post-go').dispatchEvent({ type: 'click' });
  assert.equal(sent[0][0], 'send-message');
  assert.deepEqual(composers(), []);
  app._forumRestoreDraft();
  const open = composers();
  assert.equal(open.length, 1);
  assert.equal(open[0].style.display, 'flex');
  assert.match(open[0].innerHTML, /value="Idea"/);
  assert.equal(app._refusedBox, open[0].querySelector('#forum-post-body'));
});

test('an edit refused after Escape and a second try opens the window again', async () => {
  const { app, press, composers } = await setup();
  const topic = { id: 5, user_id: 7, title: 'Old', content: 'old text', tags: [] };
  app._openForumComposer(topic);
  press();
  app._openForumComposer(topic);
  composers()[0].querySelector('#forum-post-body').value = 'new text';
  composers()[0].querySelector('#forum-post-go').dispatchEvent({ type: 'click' });
  assert.deepEqual(composers(), []);
  const box = app._lastEditDraft.reopen();
  const open = composers();
  assert.equal(open.length, 1);
  assert.equal(open[0].style.display, 'flex');
  assert.equal(box, open[0].querySelector('#forum-post-body'));
  assert.equal(box.value, 'new text');
});

test('opening the window again replaces the one already in the page', async () => {
  const { app, composers } = await setup();
  app._openForumComposer();
  app._openForumComposer();
  assert.equal(composers().length, 1);
});
