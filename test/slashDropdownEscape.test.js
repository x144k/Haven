'use strict';

// Slash commands come from Haven, bots and plugins. Their names are escaped in
// the dropdown like their descriptions, so no name can add markup.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('the slash dropdown escapes each command name', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/app-autocomplete.js'), 'utf8');
  const row = src.slice(src.indexOf('dropdown.innerHTML = shown.map('), src.indexOf(").join('');", src.indexOf('dropdown.innerHTML = shown.map(')));
  assert.match(row, /data-cmd="\$\{this\._escapeHtml\(c\.cmd\)\}"/);
  assert.match(row, /<span class="slash-cmd">\/\$\{this\._escapeHtml\(c\.cmd\)\}<\/span>/);
  assert.doesNotMatch(row, /\$\{c\.cmd\}/, 'no name goes in unescaped');
});
