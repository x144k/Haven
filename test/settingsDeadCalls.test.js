'use strict';

// Two features called methods that Haven does not define, so they quietly did
// nothing. The role display picker now redraws the member list, and the
// automod log shows each block's time in the reader's zone, not raw UTC text.

process.env.TZ = 'UTC';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function load(...names) {
  const methods = {};
  for (const name of names) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules', name), 'utf8');
    const context = vm.createContext({ module: { exports: {} }, Intl, Date, Number, JSON, Object, Map, String, console });
    vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: name });
    Object.assign(methods, context.module.exports);
  }
  return Object.create(methods);
}

test('switching the role display redraws the member list', () => {
  const app = load('app-appearance.js');
  let onChange = null;
  const drawn = [];
  app._setupPicker = (...args) => { onChange = args[5]; };
  app._renderOnlineUsers = (users) => drawn.push(users);
  app._setupRoleDisplayPicker();
  onChange();
  assert.equal(drawn.length, 0, 'nothing to draw before the list has arrived');
  app._lastOnlineUsers = [{ id: 1 }];
  onChange();
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0], app._lastOnlineUsers);
});

test('the automod log shows block times in the reader\'s zone and hour cycle', () => {
  const app = load('app-utilities.js', 'app-moderation.js');
  app._userPrefs = { timezone: 'America/New_York', time_format: '24' };
  const expected = new Date(Date.UTC(2026, 5, 7, 17, 37)).toLocaleString(undefined, { timeZone: 'America/New_York', hour12: false });
  assert.equal(app._automodLogTime('2026-06-07 17:37:00'), expected, 'the stored UTC text');
  assert.equal(app._automodLogTime('2026-06-07T17:37:00Z'), expected, 'an ISO time');
  assert.equal(app._automodLogTime('garbage'), 'garbage');
  assert.equal(app._automodLogTime(null), '');
});

test('neither feature calls the missing methods any more', () => {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', 'public/js/modules', name), 'utf8');
  assert.doesNotMatch(read('app-appearance.js'), /_updateUsers/);
  assert.doesNotMatch(read('app-moderation.js'), /_formatTimestamp\b/);
});
