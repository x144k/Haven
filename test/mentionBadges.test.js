'use strict';

// The Mention Badges plugin (public/js/plugins/mention-badges.js) on the
// sidebar: rows carry the data attributes _renderChannels gives them
// (app-channels.js), counts, sums and dots come from the app's own
// _updateBadge and _updateNestedIndicators (app-channel-unread.js), and the
// @ button's list from app-mentions.js. Its stylesheet is checked against the
// themes' own badge colors (style-themes*.css).
//
//   node --test test/mentionBadges.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const load = (file) => import(pathToFileURL(path.join(__dirname, '..', 'public/js', file)).href);
const camel = (name) => name.replace(/-(\w)/g, (_, c) => c.toUpperCase());

// Just enough of the DOM: compound selectors (.class, [data-x], [data-x="v"],
// :not(.class)), lists of them, and ":scope >" for children only.
class El {
  constructor(className = '', dataset = {}) {
    Object.assign(this, { className, dataset: { ...dataset }, children: [], parentElement: null, style: {}, textContent: '', title: '' });
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const set = (list) => { this.className = list.join(' '); };
    return {
      contains: (name) => names().includes(name),
      add: (name) => { if (!names().includes(name)) set([...names(), name]); },
      remove: (name) => set(names().filter(n => n !== name)),
      toggle: (name, on = !names().includes(name)) => { set([...names().filter(n => n !== name), ...(on ? [name] : [])]); return on; },
    };
  }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }
  matches(sel) {
    const parts = sel.match(/\.[\w-]+|\[data-[\w-]+(?:="[^"]*")?\]|:not\(\.[\w-]+\)/g) || [];
    if (parts.join('') !== sel) throw new Error(`the fake DOM cannot match ${sel}`);
    return parts.every((part) => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      if (part.startsWith(':not')) return !this.classList.contains(part.slice(6, -1));
      const [, name, value] = /^\[data-([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
      const have = this.dataset[camel(name)];
      return value === undefined ? have !== undefined : have === value;
    });
  }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(list) {
    const found = list.split(',').map(s => s.trim()).flatMap((sel) => {
      const child = sel.startsWith(':scope > ');
      return (child ? this.children : this.descendants()).filter(el => el.matches(child ? sel.slice(9) : sel));
    });
    return [...new Set(found)];
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

const chan = (id, code, extra = {}) => ({ id, code, name: code, category: 'community', ...extra });

async function setup(t, { channels, counts = {}, unseen = [], muted = [], store = {} }) {
  const body = new El();
  const storage = new Map(Object.entries({ haven_muted_channels: JSON.stringify(muted), ...store }));
  Object.assign(global, {
    t: (key) => key,
    localStorage: { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
    document: {
      visibilityState: 'visible',
      createElement: () => new El(),
      getElementById: () => null,
      querySelector: sel => body.querySelector(sel),
      querySelectorAll: sel => body.querySelectorAll(sel),
    },
  });
  t.after(() => { delete global.t; delete global.localStorage; delete global.document; });
  const [unread, mentions, plugin] = await Promise.all(['modules/app-channel-unread.js', 'modules/app-mentions.js', 'plugins/mention-badges.js'].map(load));
  const app = new Proxy({
    ...unread.default, ...mentions.default,
    user: { id: 1, username: 'me' }, channels, unreadCounts: { ...counts }, _unseenMentions: unseen.map(m => ({ ...m })),
    // The tab title and the taskbar badge are not drawn here.
    _updateTabTitle() {}, _updateDesktopBadge() {},
  },{ get: (o, k) => (k in o ? o[k] : typeof k === 'string' && k.startsWith('_') ? () => {} : undefined) });
  // As the Patcher does it: an after hook runs once the method has returned.
  const ctx = {
    app,
    patch: {
      after(obj, method, fn) {
        const original = obj[method];
        obj[method] = function (...args) { const out = original.apply(this, args); fn.call(this, args, out); return out; };
      },
    },
  };
  const add = (className, dataset, parent = body) => parent.appendChild(new El(className, dataset));
  const row = (code, dataset = {}) => add('channel-item', { code, ...dataset });
  const badge = (code) => body.querySelector(`.channel-item[data-code="${code}"]`)?.querySelector(':scope > .channel-badge:not(.channel-badge-bubble)');
  const red = (el) => !!el && el.classList.contains('has-mention');
  return { app, body, def: plugin.default, ctx, add, row, badge, red };
}

test('a count turns red for an unseen mention or reply and for a DM; other counts are plain', async (t) => {
  const env = await setup(t, {
    channels: [chan(1, 'general'), chan(2, 'random'), chan(3, 'quiet'), { id: 4, code: 'dm', is_dm: 1 }],
    counts: { general: 2, random: 40, dm: 1 },
    unseen: [{ c: 'general', id: 10 }, { c: 'quiet', id: 11 }],
  });
  for (const code of ['general', 'random', 'quiet', 'dm']) env.row(code);
  for (const code of ['general', 'random', 'dm']) env.app._updateBadge(code);
  env.def.start(env.ctx);
  assert.equal(env.red(env.badge('general')), true, 'a mention');
  assert.equal(env.red(env.badge('random')), false, 'forty messages of chatter');
  assert.equal(env.red(env.badge('dm')), true, 'a DM');
  assert.equal(env.badge('quiet'), null, 'no count, so nothing to color');
  // Counts drawn after it started are marked as they are drawn.
  env.app.unreadCounts.quiet = 1;
  env.app._updateBadge('quiet');
  assert.equal(env.red(env.badge('quiet')), true);
});

test('the color follows the @ button\'s list, also when a mention is counted after its badge is drawn', async (t) => {
  const env = await setup(t, { channels: [chan(1, 'general'), chan(2, 'random')] });
  env.row('general');
  env.row('random');
  env.def.start(env.ctx);
  // A message in another channel: the count first, then the mention
  // (app-socket-channels.js).
  env.app.unreadCounts.random = 1;
  env.app._updateBadge('random');
  assert.equal(env.red(env.badge('random')), false);
  env.app._mentionsCount({ id: 20, user_id: 2, content: 'look @me' }, 'random');
  assert.equal(env.red(env.badge('random')), true);
  env.app._mentionsSeenInChannel('random');
  assert.equal(env.red(env.badge('random')), false, 'seen elsewhere, the count stays but goes plain');
  env.app._mentionsCount({ id: 21, user_id: 2, content: 'agreed', replyContext: { user_id: 1 } }, 'random');
  assert.equal(env.red(env.badge('random')), true, 'a reply to you');
  // @everyone is not on the @ button, so it stays plain.
  env.app.unreadCounts.general = 1;
  env.app._updateBadge('general');
  env.app._mentionsCount({ id: 22, user_id: 2, content: '@everyone dinner' }, 'general');
  assert.equal(env.red(env.badge('general')), false);
});

test('a category\'s dot or count takes the color when one of its channels holds a ping, but not for a muted one', async (t) => {
  const channels = [chan(1, 'general'), chan(2, 'random'), chan(3, 'bots')];
  for (const collapsed of [false, true]) {
    const env = await setup(t, {
      channels, counts: { general: 1, random: 9, bots: 4 }, muted: ['bots'],
      unseen: [{ c: 'bots', id: 30 }], store: collapsed ? { haven_cat_collapsed_community: 'true' } : {},
    });
    const label = env.add('section-label category-label', { category: 'community' });
    for (const ch of channels) env.row(ch.code, { catGroup: 'community' });
    env.def.start(env.ctx);
    for (const ch of channels) env.app._updateBadge(ch.code);
    const sum = label.querySelector(collapsed ? ':scope > .channel-badge-bubble' : ':scope > .channel-badge-nested-dot');
    assert.ok(sum, collapsed ? 'the collapsed count' : 'the dot');
    assert.equal(env.red(env.badge('bots')), true, 'the muted channel keeps the color on its own row');
    assert.equal(env.red(sum), false, 'but adds nothing to the sum');
    env.app._mentionsCount({ id: 31, user_id: 2, content: '@me ?' }, 'general');
    assert.equal(env.red(sum), true);
    env.app._mentionsSeenInChannel('general');
    assert.equal(env.red(sum), false);
  }
});

test('a parent channel\'s and a tag row\'s dot or count take the color from their own sub-channels, and the category\'s from them too', async (t) => {
  const channels = [
    chan(1, 'hub'), chan(2, 'tools', { parent_channel_id: 1, category: 'Tools' }), chan(3, 'misc', { parent_channel_id: 1, category: 'Misc' }),
    chan(4, 'other'),
    // Another parent, with a tag of the same name.
    chan(5, 'hub2'), chan(6, 'misc2', { parent_channel_id: 5, category: 'Misc' }),
  ];
  for (const folded of [false, true]) {
    const env = await setup(t, {
      channels, counts: { tools: 2, misc: 3, other: 1, misc2: 4 }, unseen: [{ c: 'misc', id: 40 }, { c: 'other', id: 41 }],
      store: folded ? { haven_subs_collapsed_hub: 'true' } : { haven_subtag_collapsed_hub_Tools: 'true' },
    });
    const label = env.add('section-label category-label', { category: 'community' });
    const parent = (code, id, subs) => {
      const el = env.row(code, { catGroup: 'community' });
      for (const [sub, tag] of subs) {
        env.add('sub-channel-item sub-tag-label', { parentId: id, parentCode: code, tagName: tag, catSubGroup: 'community' });
        env.add('channel-item sub-channel-item', { code: sub, parentId: id, parentCode: code, subTag: tag, catSubGroup: 'community' });
      }
      return el;
    };
    const hub = parent('hub', '1', [['tools', 'Tools'], ['misc', 'Misc']]);
    if (folded) env.add('channel-collapse-arrow collapsed', {}, hub);
    parent('hub2', '5', [['misc2', 'Misc']]);
    env.row('other', { catGroup: 'community' });
    env.def.start(env.ctx);
    for (const code of ['tools', 'misc', 'misc2', 'other']) env.app._updateBadge(code);
    const tag = (code, name) => env.body.querySelector(`.sub-tag-label[data-parent-code="${code}"][data-tag-name="${name}"]`);
    // Folded, the parent row shows the sum (a count) of its sub-channels; open, a dot.
    const hubSum = () => hub.querySelector(folded ? ':scope > .channel-badge-bubble' : ':scope > .channel-badge-nested-dot');
    const catDot = () => label.querySelector(':scope > .channel-badge-nested-dot');
    assert.equal(env.red(hubSum()), true);
    // The open Misc tags show a dot.
    assert.equal(env.red(tag('hub', 'Misc').querySelector(':scope > .channel-badge-nested-dot')), true);
    assert.equal(env.red(tag('hub2', 'Misc').querySelector(':scope > .channel-badge-nested-dot')), false, 'another parent\'s tag of the same name');
    // The folded Tools tag shows a count.
    if (!folded) assert.equal(env.red(tag('hub', 'Tools').querySelector(':scope > .channel-badge-bubble')), false, 'its channel holds no ping');
    env.app._mentionsSeenInChannel('misc');
    assert.equal(env.red(hubSum()), false, 'a ping elsewhere in the category does not count');
    assert.equal(env.red(catDot()), true, 'but it does for the category');
    env.app._mentionsSeenInChannel('other');
    assert.equal(env.red(catDot()), false);
    // A sub-channel's ping also colors its parent's category.
    env.app._mentionsCount({ id: 42, user_id: 2, content: '@me look' }, 'misc');
    assert.equal(env.red(hubSum()), true);
    assert.equal(env.red(catDot()), true);
  }
});

test('switching it off takes the color marks away', async (t) => {
  const env = await setup(t, {
    channels: [chan(1, 'general'), chan(2, 'random')], counts: { general: 1, random: 1 }, unseen: [{ c: 'general', id: 50 }, { c: 'random', id: 51 }],
  });
  const label = env.add('section-label category-label', { category: 'community' });
  env.row('general', { catGroup: 'community' });
  env.row('random', { catGroup: 'community' });
  env.def.start(env.ctx);
  env.app._updateBadge('general');
  env.app._updateBadge('random');
  assert.equal(env.body.querySelectorAll('.channel-badge.has-mention, .channel-badge-nested-dot.has-mention').length, 3);
  env.def.stop(env.ctx);
  assert.equal(env.body.querySelectorAll('.channel-badge.has-mention, .channel-badge-nested-dot.has-mention').length, 0);
  assert.ok(label.querySelector(':scope > .channel-badge-nested-dot'), 'the dot itself stays');
});

// CSS split into rules, as test/fullscreenCallLayoutStyles.test.js does it.
const rulesOf = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selectors, declarations]) => ({ selectors: selectors.split(',').map(s => s.trim()).filter(Boolean), declarations }));

test('its stylesheet makes other counts plain, a ping red in every theme and unread names bold', async () => {
  const { default: def } = await load('plugins/mention-badges.js');
  const rules = rulesOf(def.styles);
  const rule = (selector) => {
    const found = rules.find(r => r.selectors.includes(selector));
    assert.ok(found, `missing CSS rule for ${selector}`);
    return found.declarations;
  };
  // Thread mention bells are counts too, and keep their amber.
  const plain = '.channel-badge:not(.has-mention):not(.thread-mention-badge)';
  const ping = '.channel-badge.has-mention:not(.thread-mention-badge)';
  assert.match(rule(plain), /background:\s*var\(--bg-tertiary\)/);
  assert.match(rule(plain), /color:\s*var\(--text-primary\)/);
  assert.match(rule(ping), /background:\s*var\(--danger\)/);
  assert.match(rule(ping), /color:\s*var\(--danger-text\)/);
  assert.match(rule('.channel-item:has(> .channel-badge:not(.channel-badge-bubble):not(.thread-mention-badge)) > .channel-name'), /font-weight:\s*600/);
  // Both outrank a theme's own badge color, [data-theme="…"] .channel-badge:
  // more classes, attributes and :not() classes.
  const weight = (selector) => (selector.match(/\.[\w-]+|\[[^\]]*\]/g) || []).length;
  const themed = ['style-themes.css', 'style-themes-win95-light.css']
    .flatMap(file => rulesOf(fs.readFileSync(path.join(__dirname, '..', 'public/css', file), 'utf8')))
    .flatMap(r => (/background/.test(r.declarations) ? r.selectors.filter(s => /\.channel-badge$/.test(s)) : []));
  assert.ok(themed.length > 0, 'the themes that color counts');
  for (const selector of themed) {
    assert.doesNotMatch(selector, /#/, selector);
    assert.ok(weight(selector) < weight(plain) && weight(selector) < weight(ping), selector);
  }
});
