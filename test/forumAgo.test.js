'use strict';

/**
 * Forum cards and the open topic's title bar say "5m ago" with the thread
 * preview's formatter and keys, so one translation covers both.
 *
 *   node --test test/forumAgo.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const mod = (f) => pathToFileURL(path.join(ROOT, 'public', 'js', 'modules', f)).href;
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'locales', 'en.json'), 'utf8'));

let app;
test.before(async () => {
  const [forum, threads] = await Promise.all(['app-forum.js', 'app-threads.js'].map(async (f) => (await import(mod(f))).default));
  app = Object.assign(Object.create(null), forum, threads, { _fmtDate: () => 'a date' });
});
test.afterEach(() => { delete global.t; });

const ago = (ms) => new Date(Date.now() - ms);
const SPANS = [30e3, 5 * 60e3, 3 * 3600e3, 2 * 86400e3];

test('a forum time uses the thread preview keys', () => {
  global.t = (k, v) => `${k}${v ? JSON.stringify(v) : ''}`;
  for (const ms of SPANS) {
    const when = ago(ms);
    assert.equal(app._forumAgo(when), app._relativeTime(when.toISOString()), `${ms} ms ago`);
  }
});

test('the English wording is unchanged', () => {
  global.t = (k, v = {}) => String(k.split('.').reduce((o, p) => o && o[p], en)).replace(/\{\{(\w+)\}\}/g, (_, n) => v[n]);
  assert.deepEqual(SPANS.map(ms => app._forumAgo(ago(ms))), ['just now', '5m ago', '3h ago', '2d ago']);
});

test('a topic older than 30 days shows its date', () => {
  global.t = (k) => k;
  assert.equal(app._forumAgo(ago(31 * 86400e3)), 'a date');
  assert.equal(app._forumAgo(ago(29 * 86400e3)), 'thread_runtime.days_ago');
});

test('no locale keeps the forum copies of the keys', () => {
  const dir = path.join(ROOT, 'public', 'locales');
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
    const forum = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).forum || {};
    for (const k of ['just_now', 'minutes_ago', 'hours_ago', 'days_ago']) assert.equal(forum[k], undefined, `${f} forum.${k}`);
  }
});
