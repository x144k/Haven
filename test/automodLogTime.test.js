'use strict';

// The auto-mod log in Server Admin shows when each block happened in the
// reader's zone and hour cycle, as edited tags, invite expiry and scheduled
// messages do, not the raw UTC text the server sends.
//
//   node --test test/automodLogTime.test.js

process.env.TZ = 'UTC';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
// _renderAutomodLog lives in app-moderation, the time helpers in app-utilities
// and _escapeHtml in app-context. The real app mixes them into one object.
const MODULES = ['app-utilities.js', 'app-moderation.js', 'app-context.js'];

/** Enough of a DOM element for _escapeHtml (textContent in, innerHTML out). */
function fakeElement() {
  let text = '';
  return {
    set textContent(v) { text = String(v); },
    get textContent() { return text; },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
  };
}

function loadApp(elements) {
  const sandbox = {
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: () => fakeElement(),
    },
    Intl, Date, Number, Math, JSON, String, Array, Object, RegExp, Error,
    t: (key) => key,
    console,
  };
  const methods = {};
  for (const name of MODULES) {
    const source = fs.readFileSync(path.join(ROOT, 'public/js/modules', name), 'utf8');
    const context = vm.createContext({ module: { exports: {} }, exports: {}, ...sandbox });
    vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: name });
    Object.assign(methods, context.module.exports);
  }
  return Object.create(methods);
}

test('the auto-mod log shows block times in the reader\'s zone and hour cycle', () => {
  const list = { innerHTML: '' };
  const app = loadApp({ 'automod-log-list': list });
  app._userPrefs = { timezone: 'America/New_York', time_format: '24' };

  // Both get-automod-log handlers send created_at through utcStamp.
  const sent = '2026-06-07T17:37:00Z';
  app._renderAutomodLog({ entries: [{ username: 'mallory', rule: 'link', host: 'example.com', created_at: sent }] });

  const expected = new Date(Date.UTC(2026, 5, 7, 17, 37)).toLocaleString(undefined, { timeZone: 'America/New_York', hour12: false });
  assert.ok(list.innerHTML.includes(`<span class="muted-text">${expected}</span>`), list.innerHTML);
  assert.ok(!list.innerHTML.includes(sent), 'not the raw UTC text');
});
