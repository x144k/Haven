'use strict';
// The role display picker chooses whether a role colors a member's name or
// shows as a dot beside it. The member list reads the choice each time it is
// drawn, and the picker asked for a redraw through _updateUsers, which Haven
// has never defined, so the list kept the old look until it was next redrawn.
//
//   node --test test/roleDisplayRedraw.client.test.js
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

async function setup(lastOnlineUsers) {
  const { default: appearance } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-appearance.js')).href);
  const store = {};
  global.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
  const button = (value) => {
    const btn = { dataset: { roledisplay: value }, classList: { toggle() {} }, setAttribute() {}, closest: (sel) => (sel === '.density-btn' ? btn : null) };
    return btn;
  };
  const buttons = [button('colored-name'), button('dot')];
  let click = null;
  const picker = { querySelectorAll: () => buttons, addEventListener: (type, fn) => { if (type === 'click') click = fn; }, contains: (b) => buttons.includes(b) };
  global.document = { getElementById: (id) => (id === 'role-display-picker' ? picker : null), documentElement: { dataset: {} } };
  const drawn = [];
  const app = new Proxy({
    _lastOnlineUsers: lastOnlineUsers,
    _setupPicker: appearance._setupPicker,
    _renderOnlineUsers: (users) => drawn.push({ users, mode: store['haven-role-display'] }),
  }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  appearance._setupRoleDisplayPicker.call(app);
  return { pick: (value) => click({ target: buttons.find((b) => b.dataset.roledisplay === value) }), drawn };
}

test.afterEach(() => { delete global.document; delete global.localStorage; });

test('switching the role display redraws the member list with the new choice', async () => {
  const users = [{ id: 1, username: 'alice', role: { name: 'Mod', color: '#f00' } }];
  const { pick, drawn } = await setup(users);
  pick('dot');
  assert.equal(drawn.length, 1);
  assert.equal(drawn[0].users, users, 'the last member list the server sent');
  assert.equal(drawn[0].mode, 'dot', 'saved before the redraw reads it');
  pick('colored-name');
  assert.deepEqual(drawn.map((d) => d.mode), ['dot', 'colored-name']);
});

test('before the member list has arrived there is nothing to redraw', async () => {
  const { pick, drawn } = await setup(undefined);
  pick('dot');
  assert.equal(drawn.length, 0);
});
