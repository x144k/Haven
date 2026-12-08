'use strict';

// The Notification Prompt plugin (public/js/plugins/notification-prompt.js):
// the bar it puts under the channel header, and the Push Notifications
// toggle in Settings (#push-notif-enabled), whose change handler in
// app-context.js asks for permission and subscribes.
//
//   node --test test/notificationPrompt.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const load = () => import(pathToFileURL(path.join(ROOT, 'public/js/plugins/notification-prompt.js')).href);
const settle = () => new Promise(resolve => setImmediate(resolve));
const KEY = 'haven_push_prompt_dismissed_7';
const NAVIGATOR = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

// Just enough of an element: children in order, after() and remove(), and
// real events.
class El extends EventTarget {
  constructor(tag) {
    super();
    Object.assign(this, { tag, className: '', textContent: '', type: '', attrs: {}, children: [], parent: null, checked: false, disabled: false });
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  append(...els) { for (const el of els) { el.parent = this; this.children.push(el); } }
  after(el) {
    const list = this.parent.children;
    list.splice(list.indexOf(this) + 1, 0, el);
    el.parent = this.parent;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  click() { this.dispatchEvent(new Event('click')); }
}

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

// A browser tab that supports push, with permission not yet asked, unless
// the options say otherwise. `toggle` sets the Settings toggle's state;
// `missing` names browser features to leave out.
async function setup(t, {
  permission = 'default', ready = Promise.resolve({}), store = new Map(), storage = null, userId = 7,
  toggle: toggleState = {}, cooldown = 0, desktop, userAgent = 'Mozilla/5.0', attrs = [], framed = false, missing = [],
} = {}) {
  const def = (await load()).default;
  // The header, then the welcome screen and the message area (app.html).
  const main = new El('main');
  const header = new El('header');
  header.className = 'channel-header';
  main.append(header, new El('div'), new El('div'));
  const toggle = Object.assign(new El('input'), toggleState);
  // The app's own handler (_setupPushNotifications), which subscribes when
  // the toggle is ticked. `during` records whether it ran inside a click.
  const subscribed = [];
  let clicking = false;
  toggle.addEventListener('change', () => { if (toggle.checked) subscribed.push({ during: clicking }); });

  const win = { PushManager: function PushManager() {}, havenDesktop: desktop };
  win.top = framed ? {} : win;
  if (missing.includes('PushManager')) delete win.PushManager;
  const nav = { userAgent, serviceWorker: { ready } };
  if (missing.includes('serviceWorker')) delete nav.serviceWorker;
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true });
  Object.assign(global, {
    window: win,
    Notification: missing.includes('Notification') ? undefined : { permission },
    localStorage: storage || { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); } },
    document: {
      documentElement: { hasAttribute: name => attrs.includes(name) },
      getElementById: id => (id === 'push-notif-enabled' ? toggle : null),
      querySelector: sel => (sel === '.channel-header' ? header : null),
      createElement: tag => new El(tag),
    },
  });
  t.after(() => {
    for (const name of ['window', 'Notification', 'localStorage', 'document']) delete global[name];
    Object.defineProperty(globalThis, 'navigator', NAVIGATOR);
  });

  // As the runtime's context does it: listeners and disposers are undone on stop.
  const disposers = [];
  const ctx = {
    app: { user: userId == null ? null : { id: userId }, notifications: { popupCooldownMs: cooldown } },
    t: (key, fallback) => fallback,
    on(target, type, fn) { target.addEventListener(type, fn); disposers.push(() => target.removeEventListener(type, fn)); },
    onDispose(fn) { disposers.push(fn); },
  };
  def.start(ctx);
  await settle();
  const bar = () => main.children.find(el => el.className === 'hp-push-prompt') || null;
  const button = label => bar()?.children.find(el => el.tag === 'button' && el.textContent === label);
  const click = (label) => {
    clicking = true;
    try { button(label).click(); } finally { clicking = false; }
  };
  const stop = () => { while (disposers.length) disposers.pop()(); };
  return { main, header, toggle, store, subscribed, bar, button, click, stop };
}

test('the plugin is on by default and keeps what it remembers in this browser', () => {
  const context = vm.createContext({ console, localStorage: { getItem: () => null, setItem() {} }, document: { addEventListener() {} }, setTimeout, clearTimeout });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/plugin-runtime.js'), 'utf8'), context);
  const entry = context.HavenPlugins.catalog.find(item => item.id === 'NotificationPrompt');
  assert.equal(entry?.file, 'notification-prompt.js');
  assert.equal(entry.enabledByDefault, true);
  assert.equal(entry.local, true);
});

test('Notification Prompt offers notifications under the channel header once the service worker is ready', async (t) => {
  const ready = deferred();
  const env = await setup(t, { ready: ready.promise });
  assert.equal(env.bar(), null, 'not before the service worker is ready');
  ready.resolve({});
  await settle();
  const bar = env.bar();
  assert.equal(env.main.children.indexOf(bar), env.main.children.indexOf(env.header) + 1, 'right under the header');
  assert.equal(bar.attrs.role, 'status');
  assert.equal(bar.children[0].textContent, 'Get notified about DMs and mentions');
  assert.deepEqual(bar.children.filter(el => el.tag === 'button').map(el => [el.textContent, el.type]), [['Enable', 'button'], ['Not now', 'button']]);
});

test('Enable ticks the Settings toggle and fires its change inside the click, then the account is not asked again', async (t) => {
  const env = await setup(t);
  env.click('Enable');
  assert.equal(env.toggle.checked, true, 'the toggle shows push as on');
  assert.deepEqual(env.subscribed, [{ during: true }], 'the app subscribes within the click, which browsers need to ask');
  assert.equal(env.bar(), null);
  assert.equal(env.store.get(KEY), '1');

  const again = await setup(t, { store: env.store });
  assert.equal(again.bar(), null, 'this account on this device answered already');
  const otherAccount = await setup(t, { store: env.store, userId: 8 });
  assert.notEqual(otherAccount.bar(), null, 'another account on the same device is still asked');
});

test('Not now hides the bar for good on this device and leaves push off', async (t) => {
  const env = await setup(t);
  env.click('Not now');
  assert.equal(env.bar(), null);
  assert.equal(env.toggle.checked, false);
  assert.deepEqual(env.subscribed, []);
  assert.equal(env.store.get(KEY), '1');
  const again = await setup(t, { store: env.store });
  assert.equal(again.bar(), null);
});

test('Notification Prompt stays away where push cannot work or was already decided', async (t) => {
  const blocked = () => { throw new Error('SecurityError'); };
  const cases = {
    'permission granted': { permission: 'granted' },
    'permission denied': { permission: 'denied' },
    'the app turned the toggle off (an error it explains in Settings)': { toggle: { disabled: true } },
    'push already on': { toggle: { checked: true } },
    'pop-ups set to Never': { cooldown: -1 },
    'no service worker': { missing: ['serviceWorker'] },
    'no Push API': { missing: ['PushManager'] },
    'no Notification API (an iPhone browser tab)': { missing: ['Notification'] },
    'the service worker never registered (an untrusted certificate)': { ready: new Promise(() => {}) },
    'storage that cannot keep Not now': { storage: { getItem: blocked, setItem: blocked } },
    'no account': { userId: null },
  };
  for (const [name, options] of Object.entries(cases)) {
    const env = await setup(t, options);
    assert.equal(env.bar(), null, name);
  }
});

test('Haven Desktop and the mobile shell are left to their own notifications', async (t) => {
  const cases = {
    'Haven Desktop': { desktop: {} },
    'Haven Desktop without its preload, by user agent': { userAgent: 'Mozilla/5.0 Haven/2.0 Electron/30.0.0' },
    'Haven Desktop without its preload, by the page attribute': { attrs: ['data-desktop-app'] },
    'the mobile shell (app-mobile.js), which shows Haven in a frame': { framed: true },
  };
  for (const [name, options] of Object.entries(cases)) {
    const env = await setup(t, options);
    assert.equal(env.bar(), null, name);
  }
});

test('switching the plugin off takes the bar away, also before the service worker is ready', async (t) => {
  const shown = await setup(t);
  assert.notEqual(shown.bar(), null);
  shown.stop();
  assert.equal(shown.bar(), null);
  assert.equal(shown.store.has(KEY), false, 'switching it off is not an answer');

  const ready = deferred();
  const early = await setup(t, { ready: ready.promise });
  early.stop();
  ready.resolve({});
  await settle();
  assert.equal(early.bar(), null);
});

test('using the toggle in Settings while the bar is up takes the bar away without answering it', async (t) => {
  const env = await setup(t);
  env.toggle.checked = true;
  env.toggle.dispatchEvent(new Event('change'));
  assert.equal(env.bar(), null);
  assert.equal(env.store.has(KEY), false);
});
