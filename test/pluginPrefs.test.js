'use strict';

// The 'plugins' account preference (src/pluginPrefs.js), and where
// set-preference (src/socketHandlers/users.js) checks it.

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

test('set-preference saves the plugins key in its own block, before the allowed keys, and neither the list nor the length limits name it', () => {
  const users = fs.readFileSync(path.join(__dirname, '..', 'src/socketHandlers/users.js'), 'utf8');
  const handler = users.slice(users.indexOf("socket.on('set-preference'"));
  assert.match(handler, /if \(key === 'plugins'\) \{\n\s*const stored = cleanPluginPrefs\(value\);\n\s*if \(!stored\) return;\n\s*savePreference\(db, socket\.user\.id, key, stored\);\n\s*return socket\.emit\('preference-saved', \{ key, value: stored \}\);\n\s*\}/);
  const allowedKeys = handler.match(/\n\s*const allowedKeys = \[([\s\S]*?)\n\s*\];/);
  assert.ok(allowedKeys && handler.indexOf("if (key === 'plugins')") < allowedKeys.index, 'plugins is checked before the list');
  assert.doesNotMatch(allowedKeys[1], /'plugins'/);
  const maxLen = handler.match(/\n\s*const maxLen = (key === 'effects' \? 400 : [^;\n]* : 50);\n\s*if \(!allowedKeys\.includes\(key\) \|\| !value \|\| value\.length > maxLen\) return;/);
  assert.ok(maxLen, 'the length limits stay in one line, next to the list');
  assert.doesNotMatch(maxLen[1], /'plugins'/);
});
