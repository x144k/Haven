'use strict';

// The 'plugins' account preference (src/pluginPrefs.js), and the one list of
// preferences and their limits that both databases' handlers read
// (src/socketHandlers/users.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { cleanPluginPrefs, MAX_PLUGIN_PREFS_LENGTH } = require('../src/pluginPrefs');

test('the plugins preference keeps only well-formed choices, within limits', () => {
  const value = cleanPluginPrefs(JSON.stringify({
    v: 1, at: 1_700_000_000_000, extra: 'dropped',
    on: { ClearURLs: true, Unindent: false, 'bad id': true, __proto__x: true, Fake: 'yes' },
    cfg: { TextReplace: { rules: 'a => b' }, Broken: 'not an object' },
  }));
  assert.deepEqual(JSON.parse(value), { v: 1, at: 1_700_000_000_000, on: { ClearURLs: true, Unindent: false }, cfg: { TextReplace: { rules: 'a => b' } } });
  assert.equal(cleanPluginPrefs('not json'), null);
  assert.equal(cleanPluginPrefs('[]'), null);
  assert.equal(cleanPluginPrefs(JSON.stringify({ at: 0 })), null);
  assert.equal(cleanPluginPrefs(JSON.stringify({ at: 1.5 })), null);
  assert.equal(cleanPluginPrefs('x'.repeat(MAX_PLUGIN_PREFS_LENGTH + 1)), null);
  let deep = 1;
  for (let i = 0; i < 8; i++) deep = { deeper: deep };
  assert.deepEqual(JSON.parse(cleanPluginPrefs(JSON.stringify({ at: 5, cfg: { Deep: deep } }))).cfg, {}, 'settings nested too deep are dropped');
  const many = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`P${i}`, true]));
  assert.equal(Object.keys(JSON.parse(cleanPluginPrefs(JSON.stringify({ at: 5, on: many }))).on).length, 200);
});

test('both preference handlers accept the plugins key from one shared list', () => {
  const users = fs.readFileSync(path.join(__dirname, '..', 'src/socketHandlers/users.js'), 'utf8');
  const preview = fs.readFileSync(path.join(__dirname, '..', 'src/socketHandlers/postgresPreview.js'), 'utf8');
  assert.match(users, /\['plugins', MAX_PLUGIN_PREFS_LENGTH\]/);
  assert.match(users, /if \(key === 'plugins'\) \{\s*stored = cleanPluginPrefs\(value\);\s*if \(!stored\) return;/);
  assert.match(preview, /const max = PREFERENCE_LIMITS\.get\(key\);/);
  assert.match(preview, /if \(key === 'plugins'\) \{ stored = cleanPluginPrefs\(value\); if \(!stored\) return; \}/);
  assert.doesNotMatch(users + preview, /allowed(Keys)? = \[/, 'neither handler keeps a list of its own');
});
