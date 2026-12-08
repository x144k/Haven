'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const ModMode = require('../public/js/modmode.js');

function fakeClassList() {
  return { add() {}, remove() {} };
}

test('Mod Mode shows its messages through the app toast', () => {
  const previous = {
    window: global.window,
    document: global.document,
    t: global.t,
    localStorage: global.localStorage,
    CustomEvent: global.CustomEvent,
    requestAnimationFrame: global.requestAnimationFrame
  };
  const toasts = [];
  const appended = [];
  global.window = { app: { _showToast: message => toasts.push(message) } };
  global.document = {
    body: { classList: fakeClassList(), appendChild: element => appended.push(element) },
    documentElement: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} },
    createElement: () => ({ classList: fakeClassList(), remove() {} }),
    getElementById: () => null,
    querySelector: () => null,
    dispatchEvent() {}
  };
  global.t = key => key;
  global.localStorage = { setItem() {}, removeItem() {} };
  global.CustomEvent = class CustomEvent {
    constructor(type, init) { this.type = type; this.detail = init?.detail; }
  };
  global.requestAnimationFrame = () => {};
  try {
    const modMode = new ModMode();
    modMode.container = { classList: fakeClassList(), querySelectorAll: () => [] };

    modMode.toggle();
    modMode._setPanelPosition('sidebar', 'right');
    modMode.toggle();
    modMode.resetLayout();

    assert.deepEqual(toasts, ['modmode.enabled', 'modmode.moved', 'modmode.disabled', 'modmode.reset']);
    assert.deepEqual(appended, []);
  } finally {
    Object.assign(global, previous);
  }
});
