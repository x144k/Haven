'use strict';
// getRelayKey, stopDdns and localCloudflaredPath were exported with no
// caller anywhere, so they read like features the server does not have.
// Every top-level function in these modules must be used by its own file,
// another server file or a test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return jsFiles(p);
    return e.name.endsWith('.js') ? [p] : [];
  });
}

test('every function in fcm, ddns and tunnel has a caller', () => {
  const modules = ['fcm', 'ddns', 'tunnel'].map(m => path.join(root, 'src', `${m}.js`));
  const everyFile = [...jsFiles(path.join(root, 'src')), ...jsFiles(path.join(root, 'test')), path.join(root, 'server.js')]
    .filter(f => f !== __filename);
  const uncalled = [];
  for (const file of modules) {
    // The export list names every helper, so it does not count as a use.
    const own = fs.readFileSync(file, 'utf8').replace(/module\.exports\s*=\s*\{[\s\S]*?\}/, '');
    const elsewhere = everyFile.filter(f => f !== file).map(f => fs.readFileSync(f, 'utf8')).join('\n');
    for (const [, fn] of own.matchAll(/^(?:async\s+)?function\s+(\w+)\s*\(/gm)) {
      const ownUses = own.match(new RegExp(`\\b${fn}\\b`, 'g')).length - 1;
      if (ownUses === 0 && !new RegExp(`\\b${fn}\\b`).test(elsewhere)) uncalled.push(`${path.basename(file)}: ${fn}`);
    }
  }
  assert.deepEqual(uncalled, []);
});
