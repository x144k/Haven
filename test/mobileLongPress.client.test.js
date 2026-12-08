'use strict';
// A long press on a message opens the message menu on an iPhone as it does
// on Android. iOS sends no contextmenu event for a long press, so the touch
// code in app-mobile.js sends one itself.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

// Class selectors, also one inside another ('.a .b'), are all closest() needs.
const matches = (n, sel) => {
  const parts = sel.trim().split(/\s+/).map(s => s.slice(1));
  if (!n.classList.contains(parts.pop())) return false;
  for (let a = n.parent; parts.length; a = a.parent) {
    if (!a) return false;
    if (a.classList.contains(parts.at(-1))) parts.pop();
  }
  return true;
};
const node = (cls = [], parent = null) => ({
  parent, sent: [], listeners: {},
  classList: { contains: (c) => cls.includes(c), add() {}, remove() {} },
  style: { setProperty() {}, removeProperty() {} },
  closest(sel) {
    for (let n = this; n; n = n.parent) if (sel.split(',').some(s => matches(n, s))) return n;
    return null;
  },
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
  dispatchEvent(ev) { this.sent.push(ev); return true; },
  querySelector: () => null,
  querySelectorAll: () => [],
});

async function setup(t, state = {}) {
  const { default: mobile } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-mobile.js')).href);
  const messages = node();
  const els = { messages, 'message-input': node(), 'mobile-menu-btn': node(), 'mobile-users-btn': node(), 'mobile-overlay': node(), 'app-body': node() };
  global.window = { matchMedia: () => ({ matches: true }), innerWidth: 390 };
  global.document = { getElementById: (id) => els[id] || null, addEventListener() {} };
  global.MouseEvent = class extends Event {
    constructor(type, init = {}) { super(type, init); this.clientX = init.clientX; this.clientY = init.clientY; }
  };
  t.after(() => { delete global.window; delete global.document; delete global.MouseEvent; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = new Proxy({ _moveSelectionActive: !!state.picking }, { get: (o, k) => (k in o ? o[k] : () => {}) });
  mobile._setupMobile.call(app);
  const fire = (type, target, x = 100, y = 200, extra = {}) => {
    const e = { type, target, touches: [{ clientX: x, clientY: y }], cancelable: true, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    for (const fn of messages.listeners[type] || []) fn(e);
    return e;
  };
  const row = node(['message']);
  return { fire, row, text: node([], row), tick: (ms) => t.mock.timers.tick(ms) };
}

test('holding a finger still on a message sends a contextmenu where it rests, and swallows the tap it leaves', async (t) => {
  const { fire, text, tick } = await setup(t);
  fire('touchstart', text, 120, 340);
  tick(549);
  assert.equal(text.sent.length, 0);
  tick(1);
  assert.equal(text.sent.length, 1);
  const ev = text.sent[0];
  assert.ok(ev instanceof MouseEvent);
  assert.equal(ev.type, 'contextmenu');
  assert.equal(ev.bubbles, true);
  assert.equal(ev.cancelable, true);
  assert.deepEqual([ev.clientX, ev.clientY], [120, 340]);
  assert.equal(fire('touchend', text).defaultPrevented, true);
  // A plain tap afterwards is a tap again.
  fire('touchstart', text);
  tick(100);
  assert.equal(fire('touchend', text).defaultPrevented, false);
  tick(1000);
  assert.equal(text.sent.length, 1);
});

test('a scroll, an early lift, a second finger or Android\'s own contextmenu cancels it', async (t) => {
  const { fire, row, text, tick } = await setup(t);
  fire('touchstart', text, 100, 200);
  fire('touchmove', text, 111, 200);
  tick(600);
  assert.equal(text.sent.length, 0);
  fire('touchstart', text);
  tick(300);
  assert.equal(fire('touchend', text).defaultPrevented, false);
  tick(600);
  fire('touchstart', text);
  tick(300);
  fire('touchstart', text, 100, 200, { touches: [{ clientX: 100, clientY: 200 }, { clientX: 150, clientY: 260 }] });
  tick(600);
  assert.equal(text.sent.length, 0);
  fire('touchstart', text);
  tick(400);
  fire('contextmenu', row);
  tick(600);
  assert.equal(fire('touchend', text).defaultPrevented, false);
  assert.equal(text.sent.length, 0);
  // A finger that only trembles still counts as held.
  fire('touchstart', text, 100, 200);
  fire('touchmove', text, 104, 203);
  tick(550);
  assert.equal(text.sent.length, 1);
});

test('picking messages to move keeps its own long press (app-move-to-thread.js)', async (t) => {
  const { fire, text, tick } = await setup(t, { picking: true });
  fire('touchstart', text);
  tick(600);
  assert.equal(text.sent.length, 0);
  assert.equal(fire('touchend', text).defaultPrevented, false);
});

test('the edit box and a selected message\'s text keep the system long press for selecting and pasting', async (t) => {
  const { fire, row, tick } = await setup(t);
  const picked = node(['message', 'msg-selected']);
  for (const el of [node(['edit-textarea'], row), node([], node(['message-content'], picked))]) {
    fire('touchstart', el);
    tick(600);
    assert.equal(el.sent.length, 0);
    assert.equal(fire('touchend', el).defaultPrevented, false);
  }
  // The text of a message that is not selected opens the menu as usual.
  const plain = node([], node(['message-content'], row));
  fire('touchstart', plain);
  tick(550);
  assert.equal(plain.sent.length, 1);
});
