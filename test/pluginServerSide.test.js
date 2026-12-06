'use strict';

// Server plugins: the cached /api/plugins list with content hashes
// (src/pluginCatalog.js), and the browser loader that now fetches only the
// plugins switched on and lets several plugins patch one method
// (public/js/plugin-loader.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { createPluginCatalog, parseMeta } = require('../src/pluginCatalog');

const PLUGIN = (name, body = '') => `/**\n * @name ${name}\n * @description Does ${name} things\n * @author Tester\n * @version 1.0.0\n */\nclass ${name} { start() {} stop() {} }\n${body}`;

test('plugin metadata comes from the first comment block', () => {
  assert.deepEqual(parseMeta(PLUGIN('Alpha')), { name: 'Alpha', description: 'Does Alpha things', author: 'Tester', version: '1.0.0' });
  assert.deepEqual(parseMeta('no comment here'), {});
});

test('the plugin list hashes each file and reads it again only when it changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-plugins-'));
  try {
    fs.writeFileSync(path.join(dir, 'Alpha.plugin.js'), PLUGIN('Alpha'));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a plugin');
    const catalog = createPluginCatalog(dir);
    const [first] = catalog.list();
    assert.equal(first.file, 'Alpha.plugin.js');
    assert.equal(first.name, 'Alpha');
    assert.match(first.hash, /^[0-9a-f]{16}$/);
    assert.equal(catalog.list()[0], first, 'an unchanged file is served from the cache');
    assert.equal(catalog.isCurrentHash('Alpha.plugin.js', first.hash), true);
    assert.equal(catalog.isCurrentHash('Alpha.plugin.js', 'stale'), false);
    assert.equal(catalog.isCurrentHash('Alpha.plugin.js', undefined), false);

    fs.writeFileSync(path.join(dir, 'Alpha.plugin.js'), PLUGIN('Alpha', '// changed, and longer'));
    const [second] = catalog.list();
    assert.notEqual(second.hash, first.hash);
    assert.equal(catalog.isCurrentHash('Alpha.plugin.js', first.hash), false, 'the old URL is no longer marked immutable');

    fs.unlinkSync(path.join(dir, 'Alpha.plugin.js'));
    assert.deepEqual(catalog.list(), []);
    assert.equal(catalog.isCurrentHash('Alpha.plugin.js', second.hash), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a plugin file is served immutable only at its current hash', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /if \(pluginCatalog\.isCurrentHash\(file, req\.query\.v\)\) res\.locals\.immutable = true;/);
  assert.match(server, /'public, max-age=31536000, immutable'/);
});

// ── plugin-loader.js in a small fake browser ──
const LOADER = fs.readFileSync(path.join(__dirname, '..', 'public/js/plugin-loader.js'), 'utf8');

function storage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
}

function eventTarget() {
  const listeners = new Map();
  return {
    addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    dispatchEvent: (event) => { for (const fn of [...(listeners.get(event.type) || [])]) fn(event); return true; },
  };
}

function loadLoader({ plugins = [], code = {}, enabled = [] } = {}) {
  const fetches = [];
  const started = [];
  const attrs = new Map();
  const documentElement = {
    style: { setProperty() {}, removeProperty() {} }, classList: { add() {}, remove() {} },
    setAttribute: (n, v) => attrs.set(n, String(v)), removeAttribute: n => attrs.delete(n),
    hasAttribute: n => attrs.has(n), getAttribute: n => (attrs.has(n) ? attrs.get(n) : null),
  };
  const document = Object.assign(eventTarget(), {
    readyState: 'complete', body: null, documentElement, head: { appendChild() {} },
    createElement: tag => ({ tagName: tag.toUpperCase(), remove() {}, setAttribute() {} }),
    getElementById: () => null, querySelectorAll: () => [],
  });
  const location = { search: '', href: 'https://haven.test/app', assign() {} };
  const window = Object.assign(eventTarget(), { location, confirm: () => false, started });
  const fetch = async (url) => {
    fetches.push(url);
    if (url === '/api/plugins') return { ok: true, json: async () => plugins };
    if (url === '/api/themes') return { ok: true, json: async () => [] };
    const file = decodeURIComponent(url.replace(/^\/plugins\//, '').replace(/\?.*$/, ''));
    return code[file] ? { ok: true, text: async () => code[file] } : { ok: false, status: 404, text: async () => '' };
  };
  vm.runInNewContext(LOADER, {
    console: { log() {}, warn() {}, error() {} },
    CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    document, fetch, globalThis: window, window, location,
    localStorage: storage({ haven_enabled_plugins: JSON.stringify(enabled) }), sessionStorage: storage(),
    setTimeout: fn => (fn(), 1), t: key => key, URLSearchParams,
  });
  return { window, document, fetches, started };
}

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
const source = (name) => `class ${name} { start() { _win.started.push('${name}'); } stop() {} }\n_win.${name} = ${name};`;

test('only the plugins switched on are fetched, at their content hash, and each starts once', async () => {
  const env = loadLoader({
    plugins: [{ file: 'Alpha.plugin.js', name: 'Alpha', hash: 'aaaa1111aaaa1111' }, { file: 'Beta.plugin.js', name: 'Beta', hash: 'bbbb2222bbbb2222' }],
    code: { 'Alpha.plugin.js': source('Alpha'), 'Beta.plugin.js': source('Beta') },
    enabled: ['Alpha.plugin.js'],
  });
  env.document.dispatchEvent({ type: 'haven:app-ready' });
  await settle();
  assert.deepEqual(env.fetches.filter(url => url.startsWith('/plugins/')), ['/plugins/Alpha.plugin.js?v=aaaa1111aaaa1111']);
  assert.deepEqual(env.started, ['Alpha']);
  const loader = env.window.HavenPluginLoader;
  assert.equal(loader.loadedPlugins.get('Beta.plugin.js').instance, null, 'Beta is listed but not run');
  assert.equal(await loader.enablePlugin('Beta.plugin.js'), true);
  assert.deepEqual(env.started, ['Alpha', 'Beta']);
  assert.equal(await loader.enablePlugin('Beta.plugin.js'), true);
  assert.deepEqual(env.started, ['Alpha', 'Beta'], 'enabling twice starts once');
});

test('a plugin that cannot be fetched is reported, and the rest still start', async () => {
  const env = loadLoader({
    plugins: [{ file: 'Gone.plugin.js', name: 'Gone' }, { file: 'Alpha.plugin.js', name: 'Alpha' }],
    code: { 'Alpha.plugin.js': source('Alpha') },
    enabled: ['Gone.plugin.js', 'Alpha.plugin.js'],
  });
  env.document.dispatchEvent({ type: 'haven:app-ready' });
  await settle();
  assert.deepEqual(env.started, ['Alpha']);
  assert.equal(await env.window.HavenPluginLoader.enablePlugin('Gone.plugin.js'), false);
});

test('two plugins can patch one method, and removing one keeps the other', () => {
  const { window } = loadLoader();
  const { Patcher } = window.HavenApi;
  const calls = [];
  const target = { greet(name) { calls.push(`greet ${name}`); return `hi ${name}`; } };
  const original = target.greet;
  Patcher.before('A', target, 'greet', () => calls.push('A before'));
  Patcher.after('B', target, 'greet', (args, result) => `${result}!`);
  Patcher.before('C', target, 'greet', () => { throw new Error('broken plugin'); });
  assert.equal(target.greet('sam'), 'hi sam!');
  assert.deepEqual(calls, ['A before', 'greet sam']);

  Patcher.unpatchAll('A');
  calls.length = 0;
  assert.equal(target.greet('sam'), 'hi sam!', 'B still runs after A is removed');
  assert.deepEqual(calls, ['greet sam']);

  Patcher.instead('D', target, 'greet', () => { throw new Error('also broken'); });
  assert.equal(target.greet('kim'), 'hi kim!', 'a failing instead falls back to the original');

  for (const id of ['B', 'C', 'D']) Patcher.unpatchAll(id);
  assert.equal(target.greet, original, 'the original comes back once no patch is left');
});
