'use strict';

/**
 * Ctrl+K takes "#gen" and "@bob" as typed, with no space after the sign: a
 * leading # or @ keeps to channels or DMs, and the rest is searched as usual.
 *
 *   node --test test/quickSwitcher.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', 'app-channels.js'), 'utf8');

const CHANNELS = [
  { code: 'general0', name: 'general' },
  { code: 'offtopic', name: 'off-topic' },
  { code: 'gaming00', name: '#gaming' },
  { code: 'dmbob000', is_dm: 1, dm_target: { id: 2, username: 'bob' } },
  { code: 'dmgenny0', is_dm: 1, dm_target: { id: 3, username: 'genny' } },
  { code: 'group000', is_dm: 1, is_group: 1, name: 'bob and genny' },
];

function quickSwitcher(channels) {
  const input = { value: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } };
  const results = { innerHTML: '', querySelectorAll: () => [] };
  const overlay = { addEventListener() {}, querySelector: (sel) => (sel === '#quick-switcher-input' ? input : results) };
  const document = { getElementById: () => null, createElement: () => overlay, body: { appendChild() {} } };
  const context = vm.createContext({ module: { exports: {} }, t: (k) => k, document, setTimeout() {} });
  vm.runInContext(SRC.replace(/^export default/m, 'module.exports ='), context);
  const a = Object.create(context.module.exports);
  a.channels = channels;
  a.unreadCounts = {};
  a._escapeHtml = (s) => s;
  a._getNickname = (id, username) => username;
  a._groupName = (ch) => ch.name;
  a._openQuickSwitcher();
  return (query) => {
    input.value = query;
    input.listeners.input();
    return [...results.innerHTML.matchAll(/class="qs-name">([^<]*)</g)].map(m => m[1]);
  };
}

test('a leading # or @ keeps to channels or DMs and searches the rest', () => {
  const search = quickSwitcher(CHANNELS);
  assert.deepEqual(search('#gen'), ['# general']);
  assert.deepEqual(search('@bob'), ['@ bob']);
  assert.deepEqual(search('#topic'), ['# off-topic']);
  assert.deepEqual(search('@nny'), ['@ genny']);
  assert.deepEqual(search('# gen'), ['# general']);
  assert.deepEqual(search('#'), ['# general', '# off-topic', '# #gaming']);
  assert.deepEqual(search('@'), ['@ bob', '@ genny']);
});

test('a channel whose own name starts with # is still found', () => {
  assert.deepEqual(quickSwitcher(CHANNELS)('#gam'), ['# #gaming']);
});

test('a voice-only channel is labelled 🔊 and a leading # still finds it', () => {
  const search = quickSwitcher([
    ...CHANNELS,
    { code: 'lounge00', name: 'lounge', voice_enabled: 1, text_enabled: 0, media_enabled: 0 },
    { code: 'hangout0', name: 'hangout', voice_enabled: 1, text_enabled: 1, media_enabled: 1 },
  ]);
  assert.deepEqual(search('lou'), ['🔊 lounge']);
  assert.deepEqual(search('#lou'), ['🔊 lounge']);
  assert.deepEqual(search('#hang'), ['# hangout']);
  assert.deepEqual(search('#'), ['# general', '# off-topic', '# #gaming', '🔊 lounge', '# hangout']);
  assert.deepEqual(search('@'), ['@ bob', '@ genny']);
  assert.deepEqual(search('@lou'), []);
});

test('with no sign every entry is searched, and an empty box lists them all', () => {
  const search = quickSwitcher(CHANNELS);
  assert.deepEqual(search('gen'), ['# general', '@ genny', '👥 bob and genny']);
  assert.deepEqual(search(''), ['# general', '# off-topic', '# #gaming', '@ bob', '@ genny', '👥 bob and genny']);
});
