'use strict';

/**
 * A bot or webhook embed puts a widget where its text says {{custom_id}}.
 * The widget used to be swapped in inside a link's address too, so its
 * '>' closed the link tag early and dropped the masked-link mark that
 * shows the external-link warning.
 *
 *   node --test test/botWidgetLinks.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MODULES = ['app-utilities.js', 'app-message-content.js', 'app-context.js', 'app-bot-components.js'].map(name => ({
  name,
  source: fs.readFileSync(path.join(ROOT, 'public/js/modules', name), 'utf8'),
}));

function fakeElement() {
  let text = '';
  return {
    set textContent(v) { text = String(v); },
    get textContent() { return text; },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
  };
}

function loadApp() {
  const sandbox = {
    document: { documentElement: { lang: 'en-US' }, querySelectorAll: () => [], createElement: () => fakeElement() },
    navigator: { languages: ['en-US'] },
    location: { href: 'https://haven.example/app', origin: 'https://haven.example' },
    setInterval: () => 0, clearInterval: () => {},
    Intl, Date, Number, Math, JSON, String, Array, Object, RegExp, Error, URL, Map,
    t: (key) => key,
    console,
  };
  const methods = {};
  for (const mod of MODULES) {
    const context = vm.createContext({ module: { exports: {} }, exports: {}, ...sandbox });
    vm.runInContext(mod.source.replace(/^export default/m, 'module.exports ='), context, { filename: mod.name });
    Object.assign(methods, context.module.exports);
  }
  const app = Object.create(methods);
  app.user = { id: 1, username: 'tester' };
  app.channels = [];
  app.channelMembers = [];
  app._nicknames = {};
  return app;
}

const toggle = new Map([['w', { type: 'toggle', custom_id: 'w', label: 'x' }]]);

test('a widget token inside a link address stays text and the link keeps its marks', () => {
  const app = loadApp();
  const html = app._botRichText('[Free Nitro](https://evil.example/{{w}})', toggle);
  const tag = (html.match(/<a\b[^>]*>/) || [''])[0];
  assert.ok(tag.includes('data-masked-link="true"'), 'masked-link mark survives: ' + html);
  assert.ok(tag.includes('target="_blank"'), 'opens in a new tab: ' + html);
  assert.ok(tag.includes('href="https://evil.example/{{w}}"'), 'the token stays as typed in the address: ' + html);
  assert.ok(!html.includes('<input'), 'no widget inside the link tag: ' + html);
  assert.ok(html.endsWith('>Free Nitro</a>'), html);
});

test('a widget token in plain text and in a link label still becomes the widget', () => {
  const app = loadApp();
  const html = app._botRichText('on: {{w}} [{{w}}](https://example.com/a)', toggle);
  assert.equal((html.match(/<input type="checkbox" class="bot-toggle"/g) || []).length, 2, html);
  assert.ok(/<a href="https:\/\/example\.com\/a"[^>]*data-masked-link="true"><input /.test(html), html);
});

test('a widget token inside code stays as typed', () => {
  const app = loadApp();
  const html = app._botRichText('`{{w}}`', toggle);
  assert.ok(html.includes('<code class="inline-code">{{w}}</code>'), html);
});
