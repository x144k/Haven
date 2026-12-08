'use strict';

// public/js/plugin-runtime.js, run in a small fake browser. Plugin modules are
// handed in through configure({ importer }), keyed by their catalog file, so
// each test decides what a plugin does.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/plugin-runtime.js'), 'utf8');

function fakeSocket() {
  const handlers = new Map();
  return {
    connected: true,
    emitted: [],
    on(event, fn) { if (!handlers.has(event)) handlers.set(event, new Set()); handlers.get(event).add(fn); },
    off(event, fn) { handlers.get(event)?.delete(fn); },
    emit(event, data) { this.emitted.push([event, data]); },
    fire(event, data) { for (const fn of [...(handlers.get(event) || [])]) fn(data); },
    count(event) { return handlers.get(event)?.size || 0; },
  };
}

function load({ stored = null, modules = {}, suppressed = false, prefs = undefined, appElement = false } = {}) {
  const storage = new Map();
  if (stored) storage.set('haven_plugins', JSON.stringify(stored));
  const docListeners = new Map();
  const timers = [];
  const toasts = [];
  const socket = fakeSocket();
  const app = {
    socket,
    user: { id: 1, username: 'me' },
    slashCommands: [{ cmd: 'shrug' }, { cmd: 'me' }],
    _showToast: (message, type) => toasts.push([message, type]),
    _prefsReceived: prefs !== undefined,
    _userPrefs: prefs || {},
  };
  const document = {
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    getElementById: () => null,
    head: { appendChild() {} },
    createElement: () => ({ dataset: {}, remove() {} }),
  };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {}, debug() {} },
    document,
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    setInterval: () => 0,
    clearInterval: () => {},
    addEventListener() {},
    HavenPluginLoader: { suppressed },
  });
  context.window = context;
  // A browser names the page's <div id="app"> as window.app until app.js
  // replaces it with the HavenApp.
  if (appElement) context.app = { nodeType: 1, id: 'app' };
  vm.runInContext(SOURCE, context, { filename: 'plugin-runtime.js' });
  const imported = [];
  context.HavenPlugins.configure({
    importer: (url) => {
      imported.push(url);
      const file = url.replace('/js/plugins/', '');
      return modules[file] ? Promise.resolve({ default: modules[file] }) : Promise.reject(new Error(`no module ${file}`));
    },
  });
  context.app = app;
  for (const fn of docListeners.get('haven:app-ready') || []) fn();
  const flushTimers = () => {
    for (const timer of timers.splice(0)) timer.fn?.();
  };
  return { plugins: context.HavenPlugins, app, socket, storage, toasts, imported, flushTimers, docListeners };
}

const settle = () => new Promise(resolve => setImmediate(resolve));
// Objects made inside the sandbox have its prototypes; compare their data.
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));
const saved = (env) => JSON.parse(env.storage.get('haven_plugins') || 'null');
const onByDefault = (env) => [...env.plugins.catalog.filter(entry => entry.enabledByDefault)].map(entry => `/js/plugins/${entry.file}`);

test('only the plugins on by default load until one is switched on, and the hooks are free while none is', async () => {
  const env = load({ modules: { 'clear-urls.js': { id: 'ClearURLs' } } });
  await settle();
  assert.deepEqual(env.imported, onByDefault(env));
  assert.equal(env.plugins.beforeSend({ content: 'hi' }), null);
  assert.equal(env.plugins.beforeEdit({ content: 'hi' }), null);
  assert.equal(env.plugins.allowTyping('abc'), true);
  assert.deepEqual(plain(env.plugins.menuItems('message', {})), []);
});

test('switching a plugin on loads its module, starts it and remembers the choice', async () => {
  const calls = [];
  const env = load({ modules: { 'clear-urls.js': { id: 'ClearURLs', start: () => calls.push('start'), stop: () => calls.push('stop') } } });
  assert.equal(await env.plugins.setEnabled('ClearURLs', true), true);
  assert.deepEqual(env.imported, [...onByDefault(env), '/js/plugins/clear-urls.js']);
  assert.equal(env.plugins.isRunning('ClearURLs'), true);
  assert.equal(saved(env).on.ClearURLs, true);
  assert.equal(await env.plugins.setEnabled('ClearURLs', false), true);
  assert.deepEqual(calls, ['start', 'stop']);
  assert.equal(env.plugins.isRunning('ClearURLs'), false);
  assert.equal(saved(env).on.ClearURLs, false);
});

test('a plugin that is on by default starts at boot until the member switches it off', async () => {
  const lastChannel = { id: 'LastChannel' };
  const env = load({ modules: { 'last-channel.js': lastChannel } });
  await settle(); await settle();
  assert.equal(env.plugins.isRunning('LastChannel'), true);
  assert.equal(env.plugins.list().find(item => item.id === 'LastChannel').enabled, true);
  assert.equal(await env.plugins.setEnabled('LastChannel', false), true);
  assert.equal(saved(env).on.LastChannel, false);
  const later = load({ stored: saved(env), modules: { 'last-channel.js': lastChannel } });
  await settle(); await settle();
  assert.deepEqual(later.imported, onByDefault(later).filter(url => !url.endsWith('/last-channel.js')), 'switched off, its code is not even loaded');
  assert.equal(later.plugins.isRunning('LastChannel'), false);
});

test('plugins that were on start at boot, and a module with the wrong id is refused', async () => {
  const env = load({
    stored: { v: 1, at: 5, on: { ClearURLs: true, Unindent: true }, cfg: {} },
    modules: { 'clear-urls.js': { id: 'ClearURLs' }, 'unindent.js': { id: 'NotUnindent' } },
  });
  await settle(); await settle();
  assert.equal(env.plugins.isRunning('ClearURLs'), true);
  assert.equal(env.plugins.isRunning('Unindent'), false);
  const unindent = env.plugins.list().find(item => item.id === 'Unindent');
  assert.match(unindent.error, /does not export the Unindent plugin/);
});

test('the page\'s <div id="app"> is not taken for the app, so sync and socket hooks wait for the real one', async () => {
  let seen = null;
  const env = load({
    appElement: true,
    stored: { v: 1, at: 5, on: { KeywordNotify: true }, cfg: {} },
    modules: { 'keyword-notify.js': { id: 'KeywordNotify', start: (ctx) => { seen = ctx.socket; ctx.onSocket('new-message', () => {}); } } },
  });
  await settle();
  await settle();
  assert.equal(env.socket.count('preferences'), 1, 'the runtime listens for the account copy');
  assert.equal(seen, env.socket, 'a plugin that was on starts with the real socket');
  assert.equal(env.socket.count('new-message'), 1);
});

test('send hooks change the text in catalog order, and one that throws is skipped', async () => {
  const env = load({
    modules: {
      'clear-urls.js': { id: 'ClearURLs', onBeforeSend(msg) { msg.content += ' [clear]'; } },
      'silent-typing.js': { id: 'SilentTyping', onBeforeSend() { throw new Error('broken'); } },
      'text-replace.js': { id: 'TextReplace', onBeforeSend(msg) { msg.content = msg.content.replace('teh', 'the'); } },
    },
  });
  // Switched on in reverse order; the catalog decides the order they run in.
  await env.plugins.setEnabled('TextReplace', true);
  await env.plugins.setEnabled('SilentTyping', true);
  await env.plugins.setEnabled('ClearURLs', true);
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: 'teh end', channel: 'c1' })), { content: 'the end [clear]', handled: false });
});

test('a send hook can hold a message back', async () => {
  const env = load({ modules: { 'unindent.js': { id: 'Unindent', onBeforeSend: () => false } } });
  await env.plugins.setEnabled('Unindent', true);
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: 'x' })), { cancel: true });
  const edit = { id: 'Unindent', onBeforeEdit: (msg) => { msg.content = msg.content.toUpperCase(); } };
  const env2 = load({ modules: { 'unindent.js': edit } });
  await env2.plugins.setEnabled('Unindent', true);
  assert.deepEqual(plain(await env2.plugins.beforeEdit({ content: 'abc', messageId: 3 })), { content: 'ABC' });
});

test('plugin commands run before the text hooks, and a core or bot command keeps its name', async () => {
  const env = load({
    modules: {
      'message-tags.js': {
        id: 'MessageTags',
        commands: [
          { name: 'echo', args: '<text>', description: 'Echo', execute: (arg) => arg },
          { name: 'quiet', execute: () => '' },
          { name: 'boom', execute: () => { throw new Error('nope'); } },
          { name: 'shrug', execute: () => 'stolen' },
          { name: 'Bad Name', execute: () => 'x' },
        ],
      },
    },
  });
  await env.plugins.setEnabled('MessageTags', true);
  assert.deepEqual(plain(env.app.slashCommands.filter(c => c.plugin).map(c => c.cmd)), ['echo', 'quiet', 'boom']);
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: '/echo hello there' })), { content: 'hello there', handled: true });
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: '/quiet' })), { cancel: true, handled: true });
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: '/boom' })), { cancel: true, handled: true });
  assert.match(env.toasts.at(-1)[0], /\/boom did not work: nope/);
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: '/shrug' })), { content: '/shrug', handled: false });
  // A bot command that arrives later with the same name wins at send time.
  env.app.slashCommands.push({ cmd: 'echo' });
  assert.deepEqual(plain(await env.plugins.beforeSend({ content: '/echo hi' })), { content: '/echo hi', handled: false });
  await env.plugins.setEnabled('MessageTags', false);
  assert.deepEqual(plain(env.app.slashCommands.filter(c => c.plugin)), []);
});

test('settings keep only what differs from the default, and coerce what is set', async () => {
  const changes = [];
  const def = {
    id: 'AnonymiseFileNames',
    settings: {
      method: { type: 'select', default: 'random', options: [{ value: 'random' }, { value: 'timestamp' }] },
      length: { type: 'slider', default: 8, min: 4, max: 32 },
      data: { type: 'json', default: { list: [] } },
    },
    onSettingsChange: (key, value) => changes.push([key, value]),
  };
  const env = load({ modules: { 'anonymise-file-names.js': def } });
  await env.plugins.setEnabled('AnonymiseFileNames', true);
  env.plugins.setSetting('AnonymiseFileNames', 'length', '99');
  env.plugins.setSetting('AnonymiseFileNames', 'method', 'not-an-option');
  assert.equal(env.plugins.getSetting('AnonymiseFileNames', 'length'), 32);
  assert.equal(env.plugins.getSetting('AnonymiseFileNames', 'method'), 'random');
  assert.deepEqual(saved(env).cfg, { AnonymiseFileNames: { length: 32 } });
  assert.deepEqual(plain(changes), [['length', 32], ['method', 'random']]);
  // An object read from settings is a copy until it is saved back.
  const data = env.plugins.getSetting('AnonymiseFileNames', 'data');
  data.list.push('x');
  assert.deepEqual(plain(env.plugins.getSetting('AnonymiseFileNames', 'data')), { list: [] });
  const form = await env.plugins.describeSettings('AnonymiseFileNames');
  assert.deepEqual(plain(form.map(field => field.key)), ['method', 'length']);
  env.plugins.resetSettings('AnonymiseFileNames');
  assert.deepEqual(saved(env).cfg, {});
});

test('everything a plugin registers through its context is undone when it stops', async () => {
  const listeners = new Set();
  const target = { addEventListener: (type, fn) => listeners.add(fn), removeEventListener: (type, fn) => listeners.delete(fn) };
  let disposed = 0;
  const def = {
    id: 'CallTimer',
    start(ctx) {
      ctx.on(target, 'click', () => {});
      ctx.onSocket('new-message', () => {});
      ctx.onDispose(() => { disposed++; });
    },
    socket: { 'voice-user-joined': () => {} },
  };
  const env = load({ modules: { 'call-timer.js': def } });
  await env.plugins.setEnabled('CallTimer', true);
  assert.equal(listeners.size, 1);
  assert.equal(env.socket.count('new-message'), 1);
  assert.equal(env.socket.count('voice-user-joined'), 1);
  await env.plugins.setEnabled('CallTimer', false);
  assert.equal(listeners.size, 0);
  assert.equal(env.socket.count('new-message'), 0);
  assert.equal(env.socket.count('voice-user-joined'), 0);
  assert.equal(disposed, 1);
});

test('a plugin whose start throws is rolled back and reports the error', async () => {
  const env = load({ modules: { 'view-raw.js': { id: 'ViewRaw', start() { throw new Error('no DOM'); }, messageMenu: () => [] } } });
  assert.equal(await env.plugins.setEnabled('ViewRaw', true), false);
  assert.equal(env.plugins.isRunning('ViewRaw'), false);
  assert.equal(env.plugins.list().find(item => item.id === 'ViewRaw').error, 'no DOM');
  assert.deepEqual(plain(env.plugins.menuItems('message', {})), []);
});

test('menu items, typing and file hooks pass only well-formed answers through', async () => {
  const file = { name: 'secret.png', size: 3 };
  const env = load({
    modules: {
      'view-raw.js': { id: 'ViewRaw', messageMenu: () => [{ label: 'View raw', action() {} }, { label: 7 }, null] },
      'silent-typing.js': { id: 'SilentTyping', onTyping: (info) => (info.channel === 'quiet' ? false : undefined) },
      'anonymise-file-names.js': { id: 'AnonymiseFileNames', transformFile: (f) => (f.name === 'secret.png' ? { name: 'x.png', size: 3 } : 'junk') },
    },
  });
  for (const id of ['ViewRaw', 'SilentTyping', 'AnonymiseFileNames']) await env.plugins.setEnabled(id, true);
  assert.deepEqual(plain(env.plugins.menuItems('message', {}).map(item => item.label)), ['View raw']);
  assert.equal(env.plugins.allowTyping('quiet'), false);
  assert.equal(env.plugins.allowTyping('loud'), true);
  const other = { name: 'notes.txt', size: 1 };
  const out = env.plugins.transformFiles([file, other]);
  assert.equal(out[0].name, 'x.png');
  assert.equal(out[1], other);
});

test('choices sync to the account: pushed after the server copy is read, adopted when newer', async () => {
  const env = load({ modules: { 'clear-urls.js': { id: 'ClearURLs' }, 'user-notes.js': { id: 'UserNotes', settings: { notes: { type: 'json', default: {} } } } } });
  await env.plugins.setEnabled('ClearURLs', true);
  env.flushTimers();
  assert.deepEqual(env.socket.emitted, [], 'nothing is pushed before the server copy is known');

  env.socket.fire('preferences', {});
  await env.plugins.setEnabled('UserNotes', true);
  env.plugins.setSetting('UserNotes', 'notes', { 2: 'met at the meetup' });
  env.flushTimers();
  const pushes = env.socket.emitted.filter(([event]) => event === 'set-preference');
  assert.equal(pushes.length, 1);
  const pushed = JSON.parse(pushes[0][1].value);
  assert.equal(pushes[0][1].key, 'plugins');
  assert.deepEqual(pushed.on, { ClearURLs: true, UserNotes: true });
  assert.deepEqual(pushed.cfg, {}, 'local-only settings stay in this browser');

  // Another device switched ClearURLs off later: this one follows.
  const remote = { v: 1, at: pushed.at + 1000, on: { ClearURLs: false, UserNotes: true }, cfg: {} };
  env.socket.fire('preferences', { plugins: JSON.stringify(remote) });
  await settle(); await settle();
  assert.equal(env.plugins.isRunning('ClearURLs'), false);
  assert.equal(env.plugins.isRunning('UserNotes'), true);
  assert.deepEqual(plain(env.plugins.getSetting('UserNotes', 'notes')), { 2: 'met at the meetup' }, 'local notes survive the remote copy');

  // An older remote copy is replaced by this device's.
  env.socket.emitted.length = 0;
  env.socket.fire('preferences', { plugins: JSON.stringify({ v: 1, at: 1, on: {}, cfg: {} }) });
  env.flushTimers();
  assert.equal(env.socket.emitted.filter(([event]) => event === 'set-preference').length, 1);
});

test('safe mode starts nothing and refuses to switch plugins on', async () => {
  const env = load({ suppressed: true, stored: { v: 1, at: 2, on: { ClearURLs: true }, cfg: {} }, modules: { 'clear-urls.js': { id: 'ClearURLs' } } });
  await settle();
  assert.deepEqual(env.imported, []);
  assert.equal(await env.plugins.setEnabled('Unindent', true), false);
  assert.equal(env.plugins.list().find(item => item.id === 'ClearURLs').suppressed, true);
});

test('safe mode still switches a plugin off, and the choice reaches the account', async () => {
  const env = load({ suppressed: true, stored: { v: 1, at: 2, on: { KeywordNotify: true }, cfg: {} } });
  env.socket.fire('preferences', {});
  assert.equal(await env.plugins.setEnabled('KeywordNotify', false), true);
  assert.equal(saved(env).on.KeywordNotify, false);
  assert.equal(env.plugins.list().find(item => item.id === 'KeywordNotify').enabled, false);
  env.flushTimers();
  const pushes = env.socket.emitted.filter(([event]) => event === 'set-preference');
  assert.equal(JSON.parse(pushes.at(-1)[1].value).on.KeywordNotify, false);
});

test('server plugins share the list and switch through their adapter', async () => {
  const env = load();
  let on = false;
  env.plugins.registerServerPlugins([{
    file: 'Example.plugin.js', meta: { name: 'Example', author: 'Admin', version: '1.2' },
    isEnabled: () => on, isSuppressed: () => false, enable: () => { on = true; }, disable: () => { on = false; },
  }]);
  const item = env.plugins.list().find(entry => entry.id === 'Example.plugin.js');
  assert.deepEqual(plain([item.source, item.name, item.authors[0], item.version, item.hasSettings]), ['server', 'Example', 'Admin', '1.2', false]);
  assert.equal(await env.plugins.setEnabled('Example.plugin.js', true), true);
  assert.equal(on, true);
  assert.equal(env.plugins.list().find(entry => entry.id === 'Example.plugin.js').enabled, true);
});
