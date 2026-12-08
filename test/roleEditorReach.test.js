'use strict';

// The role editor ships only what can be reached. The old Assign Role modal
// lost its last caller when the 3-pane role assign center replaced it, and
// the role-side channel access list lost its element when channel access
// moved to Required roles on the channel (#5649), yet both stayed in
// app-roles.js, app.html and the stylesheets.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const filesUnder = (dir, ext) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
  const rel = path.join(dir, entry.name);
  return entry.isDirectory() ? filesUnder(rel, ext) : (rel.endsWith(ext) ? [rel] : []);
});

const roles = read('public/js/modules/app-roles.js');
const appHtml = read('public/app.html');
const clientJs = filesUnder('public/js', '.js').map(read).join('\n');

test('every role editor method is called from somewhere in the client', () => {
  const methods = [...roles.matchAll(/^(_\w+)\s*\(/gm)].map((m) => m[1]);
  assert.ok(methods.length > 10, 'found the mixin methods');
  // A definition sits at the start of a line; a use is this._x, self._x or '_x'.
  const unused = methods.filter((name) => !new RegExp(`[.'"]${name}\\b`).test(clientJs + appHtml));
  assert.deepEqual(unused, []);
});

test('every element the role editor looks up by id exists', () => {
  const lookedUp = new Set([...roles.matchAll(/getElementById\('([\w-]+)'\)/g)].map((m) => m[1]));
  const defined = new Set([...(appHtml + clientJs).matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...lookedUp].filter((id) => !defined.has(id)), []);
});

test('the role assign center is the only assign role modal, and the old styles are gone', () => {
  assert.ok(appHtml.includes('id="role-assign-center-modal"'));
  assert.equal(appHtml.includes('id="assign-role-modal"'), false, 'app.html still has #assign-role-modal');
  const css = filesUnder('public/css', '.css').map(read).join('\n');
  assert.deepEqual(css.match(/\.(?:assign-role-|rca-|role-channel-access-list)[\w-]*/g) || [], []);
  // The role editor still shows its Channel Access heading and hint.
  assert.ok(roles.includes('<div class="role-channel-access-section">'));
  assert.ok(css.includes('.role-channel-access-section {'));
});
