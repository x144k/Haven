'use strict';
// A DM opens only for the member who started it. The server also sends
// dm-opened to the member a new DM is started with, and for them it only
// joins the list: nothing should open on their screen because someone else
// clicked Message.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

async function makeApp() {
  const handlers = {};
  const emitted = [];
  const opened = [];
  const rendered = [];
  const base = {
    ...(await load('app-socket-events.js')),
    ...(await load('app-members-admin.js')),
    channels: [],
    socket: { on: (ev, fn) => { handlers[ev] = fn; }, emit: (ev, data) => emitted.push([ev, data]) },
    _openDMPiP: (code) => opened.push(code),
    _renderChannels: () => rendered.push(base.channels.map((c) => c.code)),
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  base._listenFeatureEvents.call(app);
  return { app, handlers, emitted, opened, rendered };
}

test.beforeEach(() => {
  const modal = { style: {} };
  global.t = (key) => key;
  global.document = { getElementById: (id) => (id === 'all-members-modal' ? modal : null), querySelector: () => null, querySelectorAll: () => [] };
});
test.afterEach(() => { delete global.t; delete global.document; });

test('the member a new DM is started with gets it in their list, and nothing opens', async () => {
  const { app, handlers, opened, rendered } = await makeApp();
  handlers['dm-opened']({ id: 7, code: 'aaaa0001', name: 'DM', is_dm: 1, dm_target: { id: 2, username: 'bob' } });
  assert.deepEqual(app.channels.map((c) => c.code), ['aaaa0001']);
  assert.deepEqual(rendered, [['aaaa0001']]);
  assert.deepEqual(opened, []);
});

test('the member who clicked Message gets that DM opened, and only that one', async () => {
  const { app, handlers, emitted, opened } = await makeApp();
  const clicks = {};
  const btn = { dataset: { uid: '2', uname: 'bob' }, addEventListener: (type, fn) => { clicks[type] = fn; } };
  app._bindMemberListActions({ querySelectorAll: (sel) => (sel === '.aml-btn-dm' ? [btn] : []) });
  clicks.click({ stopPropagation() {} });
  assert.deepEqual(emitted, [['start-dm', { targetUserId: 2 }]]);
  // carol starts a DM with this member while the reply is on its way
  handlers['dm-opened']({ id: 8, code: 'aaaa0002', name: 'DM', is_dm: 1, dm_target: { id: 3, username: 'carol' } });
  assert.deepEqual(opened, []);
  handlers['dm-opened']({ id: 7, code: 'aaaa0001', name: 'DM', is_dm: 1, is_self_dm: 0, dm_target: { id: 2, username: 'bob' } });
  assert.deepEqual(opened, ['aaaa0001']);
  // a later DM from bob that this member did not ask for stays closed
  handlers['dm-opened']({ id: 9, code: 'aaaa0003', name: 'DM', is_dm: 1, dm_target: { id: 2, username: 'bob' } });
  assert.deepEqual(opened, ['aaaa0001']);
  assert.deepEqual(app.channels.map((c) => c.code), ['aaaa0002', 'aaaa0001', 'aaaa0003']);
});

test('every control that starts a DM notes who it asked for', () => {
  const noted = {};
  for (const file of fs.readdirSync(modules).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(modules, file), 'utf8');
    const starts = (src.match(/emit\('start-dm'/g) || []).length;
    if (!starts) continue;
    const pairs = src.match(/_pendingDMOpen = (\w+);\n\s*(?:this|self)\.socket\.emit\('start-dm', \{ (?:targetUserId: \1|\1) \}\)/g) || [];
    noted[file] = `${pairs.length} of ${starts}`;
  }
  assert.deepEqual(noted, { 'app-context.js': '1 of 1', 'app-members-admin.js': '1 of 1', 'app-people.js': '1 of 1', 'app-users.js': '2 of 2' });
});
