'use strict';

// Changing a file's owner in a RUN step stores the whole file again in that
// step's layer, so a chown -R of /app after COPY . . made every pull download
// node_modules and the app twice.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// One entry per instruction: continuation lines joined, comments dropped
// (Docker drops comment lines inside a continued RUN too).
function instructions(text) {
  const out = [];
  let cur = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    cur += line.replace(/\\$/, ' ');
    if (line.endsWith('\\')) continue;
    if (cur.trim()) out.push(cur.trim().replace(/\s+/g, ' '));
    cur = '';
  }
  return out;
}

const steps = instructions(fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8'));

test('the app source is copied in owned by node, which updates plugins/ and themes/', () => {
  const appCopy = steps.find(s => /^COPY( --\S+)* \. \.$/.test(s));
  assert.ok(appCopy, 'the Dockerfile copies the app source with COPY . .');
  assert.match(appCopy, / --chown=node:node /);
});

test('no step after the first COPY changes the owner of files under /app', () => {
  const firstCopy = steps.findIndex(s => s.startsWith('COPY '));
  const reowning = steps.slice(firstCopy + 1)
    .filter(s => s.startsWith('RUN ') && /\bchown\b[^&;|]* \/app(\/|\s|$)/.test(s));
  assert.deepEqual(reowning, []);
});
