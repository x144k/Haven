'use strict';
// Code that names something the page or the app does not have fails quietly:
// getElementById returns null and a guard on `this._x` just skips the call.
// That kept a voice-status updater, called from 11 places, looking up two
// status-bar elements removed in March, and kept a settings call to a method
// removed in February.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const PUBLIC = path.join(__dirname, '..', 'public');
const JS = path.join(PUBLIC, 'js');

// Known wrong lookups and calls that are not fixed yet. Drop a name once its
// code is fixed.
const KNOWN_MISSING_IDS = new Set([
  'gif-panel', // mobile back handler; the picker is #gif-picker
]);
const KNOWN_DEAD_CALLS = new Set([
  '_updateUsers', // role display picker meant to redraw the member list
]);

const jsFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return jsFiles(p);
  return e.name.endsWith('.js') ? [p] : [];
});

test('client scripts look up only element ids that a page or script defines', () => {
  const scripts = jsFiles(JS);
  const pages = fs.readdirSync(PUBLIC).filter(f => f.endsWith('.html')).map(f => path.join(PUBLIC, f));
  const defined = new Set();
  for (const file of [...pages, ...scripts]) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\bid\s*[=:]\s*\\?["'`]([\w-]+)\\?["'`]/g)) defined.add(m[1]);
    for (const m of src.matchAll(/setAttribute\(\s*["'`]id["'`]\s*,\s*["'`]([\w-]+)["'`]/g)) defined.add(m[1]);
  }
  const missing = [];
  for (const file of scripts) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/getElementById\(\s*["']([\w-]+)["']\s*\)/g)) {
      if (!defined.has(m[1]) && !KNOWN_MISSING_IDS.has(m[1])) missing.push(`${path.relative(JS, file)}: #${m[1]}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});

test('every call to a private app method names one the app defines', async () => {
  const appSrc = fs.readFileSync(path.join(JS, 'app.js'), 'utf8');
  const mixins = [...appSrc.matchAll(/^import\s+\w+\s+from\s+'(\.\/modules\/[^'?]+)/gm)].map(m => path.join(JS, m[1]));
  assert.ok(mixins.length > 100, 'app.js imports its modules');

  const methods = new Set();
  for (const file of mixins) {
    for (const name of Object.keys((await import(pathToFileURL(file).href)).default)) methods.add(name);
  }
  for (const m of appSrc.matchAll(/^ {2}(?:async\s+)?(_\w+)\s*\(.*\)\s*\{/gm)) methods.add(m[1]);
  const sources = [path.join(JS, 'app.js'), ...mixins].map(f => [f, fs.readFileSync(f, 'utf8')]);
  for (const [, src] of sources) {
    for (const m of src.matchAll(/\bthis\.(_\w+)\s*=(?!=)/g)) methods.add(m[1]);
  }

  const missing = [];
  for (const [file, src] of sources) {
    for (const m of src.matchAll(/\bthis\.(_\w+)\s*(?:\?\.)?\(|typeof this\.(_\w+)/g)) {
      const name = m[1] || m[2];
      if (!methods.has(name) && !KNOWN_DEAD_CALLS.has(name)) missing.push(`${path.basename(file)}: ${name}`);
    }
  }
  assert.deepEqual([...new Set(missing)], []);
});
