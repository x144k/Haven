'use strict';

// The Mention Highlight plugin (public/js/plugins/mention-highlight.js) on
// message rows as _createMessageEl draws them (app-messages.js): a .message
// or .message-compact row with its text in .message-content, formatted here
// by the app's own _formatContent (app-message-content.js), so the chips are
// the ones the app draws. An edit reaches renderMessage the way
// app-socket-events.js calls it; a ban's notice and a burned message go
// through that file's own handlers. Its stylesheet is checked against every
// theme's colors (style-themes*.css).
//
//   node --test test/mentionHighlight.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const loadPlugin = () => import(pathToFileURL(path.join(ROOT, 'public/js/plugins/mention-highlight.js')).href);

// Just enough of the DOM: compound selectors (.class, :not(.class),
// [data-name="value"]), one descendant step between them, and lists of them.
class El {
  constructor(className = '', dataset = {}) {
    Object.assign(this, { className, dataset: { ...dataset }, children: [], parentElement: null });
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const set = (list) => { this.className = list.join(' '); };
    return {
      contains: (name) => names().includes(name),
      add: (name) => set([...names().filter(n => n !== name), name]),
      remove: (name) => set(names().filter(n => n !== name)),
      toggle: (name, on = !names().includes(name)) => { set([...names().filter(n => n !== name), ...(on ? [name] : [])]); return on; },
    };
  }
  appendChild(child) { child.parentElement = this; this.children.push(child); return child; }
  set innerHTML(html) { fill(this, html); }
  is(compound) {
    const parts = compound.match(/\.[\w-]+|:not\(\.[\w-]+\)|\[data-[\w-]+="[^"]*"\]/g) || [];
    if (parts.join('') !== compound) throw new Error(`the fake DOM cannot match ${compound}`);
    return parts.every((part) => {
      if (part.startsWith('.')) return this.classList.contains(part.slice(1));
      if (part.startsWith(':not')) return !this.classList.contains(part.slice(6, -1));
      const [, name, value] = /^\[data-([\w-]+)="([^"]*)"\]$/.exec(part);
      return this.dataset[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] === value;
    });
  }
  matches(list) {
    return list.split(',').some((sel) => {
      const steps = sel.trim().split(/\s+/);
      if (steps.length > 2) throw new Error(`the fake DOM cannot match ${sel}`);
      if (!this.is(steps.pop())) return false;
      if (!steps.length) return true;
      for (let up = this.parentElement; up; up = up.parentElement) if (up.is(steps[0])) return true;
      return false;
    });
  }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(list) { return this.descendants().filter(el => el.matches(list)); }
  querySelector(list) { return this.querySelectorAll(list)[0] || null; }
}

// The app's formatter, loaded as test/roleMentions.test.js loads it. The
// viewer is "me" (id 1) and holds Moderators; Alice is another member.
function fakeElement() {
  let text = '';
  return {
    set textContent(v) { text = String(v); },
    get textContent() { return text; },
    get innerHTML() { return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
  };
}

function loadApp() {
  const sandbox = {
    document: { documentElement: { lang: 'en-US' }, querySelectorAll: () => [], createElement: () => fakeElement() },
    navigator: { languages: ['en-US'] },
    setInterval: () => 0, clearInterval: () => {},
    Intl, Date, Number, Math, JSON, String, Array, Object, RegExp, Error, Map, Set,
    t: (key) => key,
    console,
  };
  const methods = {};
  for (const name of ['app-utilities.js', 'app-message-content.js', 'app-context.js']) {
    const source = fs.readFileSync(path.join(ROOT, 'public/js/modules', name), 'utf8');
    const context = vm.createContext({ module: { exports: {} }, exports: {}, ...sandbox });
    vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: name });
    Object.assign(methods, context.module.exports);
  }
  return Object.assign(Object.create(methods), {
    user: { id: 1, username: 'me', roles: [{ id: 7, name: 'Moderators' }] },
    channels: [],
    channelMembers: [{ id: 2, username: 'Alice', loginName: 'alice' }],
    _nicknames: {},
    _mentionableRoles: [{ id: 7, name: 'Moderators', color: '#3399ff' }, { id: 8, name: 'Game Night', color: null }],
    notifications: { roleMentionsEnabled: true },
    _lastRenderedMessages: [],
    // As app-messages.js does it: the row's classes are replaced.
    _promoteCompactToFull(el) { el.className = 'message'; },
  });
}

// The formatted text as elements, one per tag with a class.
function fill(content, html) {
  content.children = [];
  for (const [, className] of html.matchAll(/<\w+[^>]*?\sclass="([^"]*)"/g)) content.appendChild(new El(className));
}

const msg = (id, userId, content, extra = {}) => ({ id, user_id: userId, content, ...extra });

async function setup(t) {
  const body = new El();
  global.document = { querySelectorAll: sel => body.querySelectorAll(sel) };
  t.after(() => { delete global.document; });
  const def = (await loadPlugin()).default;
  const app = loadApp();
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
  // A row as _createMessageEl draws it: a reply banner above the text, a
  // bot's parts under it.
  const row = (m, { compact = false } = {}) => {
    const el = body.appendChild(new El(compact ? 'message-compact' : 'message', { msgId: String(m.id), userId: String(m.user_id) }));
    const inner = el.appendChild(new El('message-body'));
    if (m.replyContext) inner.appendChild(new El('reply-banner'));
    fill(inner.appendChild(new El('message-content')), app._formatContent(m.content));
    return el;
  };
  const draw = (m, opts) => { const el = row(m, opts); def.renderMessage(el, m, ctx); return el; };
  // app-socket-events.js: the text is redrawn, and the plugin is told the
  // id, author, text and time only. The author is the event's userId, which
  // a role menu's edit (roles.js) leaves out.
  const edit = (el, content, author = { user_id: Number(el.dataset.userId) }) => {
    fill(el.querySelector('.message-content'), app._formatContent(content));
    def.renderMessage(el, { id: Number(el.dataset.msgId), ...author, content, edited_at: '2026-12-08 10:00:00' }, ctx);
  };
  const hit = (el) => el.classList.contains('hp-mention-hit');
  return { app, body, def, ctx, row, draw, edit, hit };
}

// The app's own socket handlers (app-socket-events.js) on the page above,
// with this plugin the one that draws on messages (plugin-runtime.js).
function listen(env) {
  const handlers = {};
  const source = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-socket-events.js'), 'utf8');
  const context = vm.createContext({
    module: { exports: {} }, t: (key) => key, setInterval: () => 0,
    document: { querySelectorAll: sel => env.body.querySelectorAll(sel) },
    HavenPlugins: { renderMessage: (el, m) => env.def.renderMessage(el, m || {}, env.ctx) },
  });
  vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-socket-events.js' });
  Object.assign(env.app, context.module.exports, { currentChannel: 'general', socket: { on: (event, fn) => { handlers[event] = fn; }, emit() {} } });
  env.app._listenMessageChanges();
  env.app._listenAdminAndPrefs();
  return handlers;
}

test('the chips it looks for are the ones the app draws', () => {
  const app = loadApp();
  assert.match(app._formatContent('hey @me'), /class="mention mention-self"/);
  assert.match(app._formatContent('paging @Moderators'), /class="mention mention-role mention-self"/);
  assert.match(app._formatContent('@everyone and @here'), /class="mention mention-everyone"[^]*class="mention mention-everyone"/);
  assert.doesNotMatch(app._formatContent('hey @alice and @Game Night'), /mention-self|mention-everyone/);
});

test('a message that @mentions you or a role you hold, or uses @everyone or @here, is highlighted', async (t) => {
  const env = await setup(t);
  let id = 100;
  for (const content of ['hey @me', 'paging @Moderators', '@everyone dinner', 'anyone @here?']) {
    assert.equal(env.hit(env.draw(msg(id++, 2, content))), true, content);
  }
  assert.equal(env.hit(env.draw(msg(id++, 2, 'and @me'), { compact: true })), true, 'a follow-up line too');
  for (const content of ['just chatting', 'hey @alice', 'paging @Game Night', 'write to me@example.com', 'me and you']) {
    assert.equal(env.hit(env.draw(msg(id++, 2, content))), false, content);
  }
});

test('a reply to one of your messages is highlighted, a reply to someone else is not', async (t) => {
  const env = await setup(t);
  assert.equal(env.hit(env.draw(msg(200, 2, 'agreed', { replyContext: { id: 5, user_id: 1 } }))), true);
  assert.equal(env.hit(env.draw(msg(201, 2, 'agreed', { replyContext: { id: 6, user_id: 3 } }))), false);
  assert.equal(env.hit(env.draw(msg(202, 2, 'agreed', { replyContext: null }))), false, 'the message it replied to is gone');
  // A webhook or bot message has no author id.
  assert.equal(env.hit(env.draw(msg(203, null, 'build passed', { replyContext: { id: 7, user_id: 1 } }))), true);
});

test('your own messages are never highlighted', async (t) => {
  const env = await setup(t);
  let id = 300;
  for (const content of ['note to self @me', '@everyone hello', 'paging @Moderators']) {
    assert.equal(env.hit(env.draw(msg(id++, 1, content))), false, content);
  }
  assert.equal(env.hit(env.draw(msg(id++, 1, 'and another thing', { replyContext: { id: 8, user_id: 1 } }))), false);
});

test('an edit moves the highlight with the mention, and a reply to you keeps it', async (t) => {
  const env = await setup(t);
  const plain = env.draw(msg(400, 2, 'hello'));
  env.edit(plain, 'hello @me');
  assert.equal(env.hit(plain), true);
  env.edit(plain, 'hello');
  assert.equal(env.hit(plain), false);
  const reply = env.draw(msg(401, 2, 'sure', { replyContext: { id: 9, user_id: 1 } }));
  env.edit(reply, 'sure, later');
  assert.equal(env.hit(reply), true, 'the edit does not say what it replies to');
  const other = env.draw(msg(402, 2, 'sure @me', { replyContext: { id: 10, user_id: 3 } }));
  env.edit(other, 'sure');
  assert.equal(env.hit(other), false);
});

test('an edit that does not say whose message it is goes by the row\'s author', async (t) => {
  const env = await setup(t);
  const mine = env.draw(msg(450, 1, 'pick your roles'));
  env.edit(mine, '@everyone pick your roles', { user_id: undefined });
  assert.equal(env.hit(mine), false, 'your own role menu');
  const theirs = env.draw(msg(451, 2, 'pick your roles'));
  env.edit(theirs, '@everyone pick your roles', { user_id: undefined });
  assert.equal(env.hit(theirs), true);
});

test('only the message text counts, and only chat rows are marked', async (t) => {
  const env = await setup(t);
  // A bot's embed is formatted like a message, so it can hold a chip too.
  const report = env.row(msg(500, 2, 'daily report'));
  report.querySelector('.message-body').appendChild(new El('bot-parts')).appendChild(new El('bot-embed-desc')).appendChild(new El('mention mention-self'));
  env.def.renderMessage(report, msg(500, 2, 'daily report'), env.ctx);
  assert.equal(env.hit(report), false);
  // An edit redraws every copy of the message, search results included.
  const result = env.body.appendChild(new El('search-result-item', { msgId: '501', userId: '2' }));
  fill(result.appendChild(new El('message-content search-result-content')), env.app._formatContent('@me'));
  env.def.renderMessage(result, msg(501, 2, '@me'), env.ctx);
  assert.equal(env.hit(result), false);
});

test('with @Role mentions switched off in Settings, a role ping is an ordinary message', async (t) => {
  const env = await setup(t);
  env.app.notifications.roleMentionsEnabled = false;
  assert.equal(env.hit(env.draw(msg(600, 2, 'paging @Moderators'))), false);
  assert.equal(env.hit(env.draw(msg(601, 2, 'paging @Moderators and @me'))), true);
  assert.equal(env.hit(env.draw(msg(602, 2, '@everyone'))), true);
});

test('rows drawn before it started are marked when it starts, replies from the last full draw', async (t) => {
  const env = await setup(t);
  const drawn = [msg(700, 1, 'lunch?'), msg(701, 2, 'yes', { replyContext: { id: 700, user_id: 1 } }), msg(702, 2, 'look @me'), msg(703, 2, 'nice')];
  env.app._lastRenderedMessages = drawn;
  const rows = drawn.map(m => env.row(m));
  const live = env.row(msg(704, 2, '@here live'));
  const mineLive = env.row(msg(705, 1, '@here from me'));
  env.def.start(env.ctx);
  assert.deepEqual(rows.map(env.hit), [false, true, true, false]);
  assert.equal(env.hit(live), true, 'a message that came in after the last full draw');
  assert.equal(env.hit(mineLive), false, 'and your own, which the row says is yours');
  env.edit(rows[1], 'yes!');
  assert.equal(env.hit(rows[1]), true);
});

test('a follow-up line keeps its highlight when the message above it is deleted', async (t) => {
  const env = await setup(t);
  env.def.start(env.ctx);
  env.draw(msg(800, 2, 'hi'));
  const next = env.draw(msg(801, 2, 'and @me'), { compact: true });
  env.app._promoteCompactToFull(next);
  assert.equal(next.classList.contains('message'), true);
  assert.equal(env.hit(next), true);
  env.draw(msg(802, 1, 'hi'));
  const mine = env.draw(msg(803, 1, '@everyone'), { compact: true });
  env.app._promoteCompactToFull(mine);
  assert.equal(env.hit(mine), false, 'your own line stays plain');
});

test('a ping that a ban replaces with its notice loses its highlight, a reply to you keeps it', async (t) => {
  const env = await setup(t);
  const on = listen(env);
  const ping = env.draw(msg(1000, 2, 'hey @me'));
  const reply = env.draw(msg(1001, 2, 'sure', { replyContext: { id: 12, user_id: 1 } }));
  const other = env.draw(msg(1002, 3, '@here'));
  // Banned with "Replace messages with placeholder" (moderation.js).
  on['user-messages-purged']({ channelCode: 'general', userId: 2, placeholder: 'User banned.' });
  assert.equal(ping.dataset.rawContent, 'User banned.', 'the app swapped the text');
  assert.equal(env.hit(ping), false);
  assert.equal(env.hit(reply), true, 'its reply banner is still there');
  assert.equal(env.hit(other), true, 'another member\'s message');
});

test('a ping that burns after reading loses its highlight, a reply to you keeps it', async (t) => {
  const env = await setup(t);
  const on = listen(env);
  const ping = env.draw(msg(1100, 2, 'psst @me'));
  const reply = env.draw(msg(1101, 2, 'psst', { replyContext: { id: 13, user_id: 1 } }));
  const other = env.draw(msg(1102, 2, 'and @me'));
  // The server's burn sweep (messages.js) deleted them.
  on['message-burned']({ channelCode: 'dm', messageId: 1100 });
  on['message-burned']({ channelCode: 'dm', messageId: 1101 });
  assert.ok(ping.querySelector('.burn-complete-label'), 'the app swapped the text');
  assert.equal(env.hit(ping), false);
  assert.equal(env.hit(reply), true, 'its reply banner is still there');
  assert.equal(env.hit(other), true, 'a message that did not burn');
});

test('switching it off takes every highlight away', async (t) => {
  const env = await setup(t);
  env.def.start(env.ctx);
  env.draw(msg(900, 2, 'hey @me'));
  const reply = env.draw(msg(901, 2, 'ok', { replyContext: { id: 11, user_id: 1 } }));
  assert.equal(env.body.querySelectorAll('.hp-mention-hit').length, 2);
  env.def.stop(env.ctx);
  assert.equal(env.body.querySelectorAll('.hp-mention-hit').length, 0);
  // Switched on again, the rows on screen get it back, the reply too.
  env.def.start(env.ctx);
  assert.equal(env.body.querySelectorAll('.hp-mention-hit').length, 2);
  assert.equal(env.hit(reply), true);
});

// CSS split into rules, as test/mentionBadges.test.js does it.
const rulesOf = (css) => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(([, selectors, declarations]) => ({ selectors: selectors.split(',').map(s => s.trim()).filter(Boolean), declarations }));

// WCAG relative luminance and contrast ratio of #rrggbb colors.
const rgb = (hex) => { const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim()); if (!m) return null; const h = m[1].length === 3 ? [...m[1]].map(c => c + c).join('') : m[1]; return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); };
const luminance = (c) => { const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

test('its stylesheet tints a ping\'s row and bar with --warning, readable in every theme, light and dark', async () => {
  const { default: def } = await loadPlugin();
  const rule = rulesOf(def.styles).find(r => r.selectors.includes('.message.hp-mention-hit'));
  assert.ok(rule, 'a rule for the row');
  assert.ok(rule.selectors.includes('.message-compact.hp-mention-hit'), 'and for a follow-up line');
  // Two classes, as heavy as .message:hover, so hovering keeps the look.
  for (const selector of rule.selectors.filter(s => !s.startsWith(':root'))) assert.equal((selector.match(/\.[\w-]+/g) || []).length, 2, selector);
  const tint = /background:\s*color-mix\(in srgb, var\(--warning\) (\d+)%, transparent\)/.exec(rule.declarations);
  assert.ok(tint, 'a wash of --warning behind the row');
  assert.match(rule.declarations, /box-shadow:\s*inset 2px 0 0 var\(--warning\)/);

  const share = Number(tint[1]) / 100;
  const themes = ['style-themes.css', 'style-themes-win95-light.css']
    .flatMap(file => rulesOf(fs.readFileSync(path.join(ROOT, 'public/css', file), 'utf8')))
    .filter(r => /--(bg-primary|text-primary|warning)\s*:/.test(r.declarations))
    .map(r => ({ name: r.selectors.join(', '), vars: Object.fromEntries([...r.declarations.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()])) }));
  const root = themes.find(th => th.name.startsWith(':root')).vars;
  let light = 0, dark = 0;
  for (const theme of themes) {
    const [bg, text, warning] = ['--bg-primary', '--text-primary', '--warning'].map(k => rgb(theme.vars[k] ?? root[k]));
    assert.ok(bg && text && warning, `${theme.name} uses #rrggbb colors`);
    const tinted = warning.map((v, i) => v * share + bg[i] * (1 - share));
    assert.ok(contrast(text, tinted) >= 4.5, `${theme.name}: text on a highlighted row ${contrast(text, tinted).toFixed(2)}:1`);
    luminance(bg) > 0.5 ? light++ : dark++;
  }
  assert.ok(light >= 4 && dark >= 20, `${light} light and ${dark} dark themes checked`);
});

// Specificity of a selector as one number, enough for these: ids, then
// classes, attributes and pseudo-classes such as :root.
const weight = (selector) => {
  const s = selector.replace(/"[^"]*"/g, '');
  return 100 * (s.match(/#[\w-]+/g) || []).length + (s.match(/\.[\w-]+|\[[^\]]*\]|(?<!:):[\w-]+/g) || []).length;
};

test('a ping keeps its look on an official message whichever look the reader picked for those', async () => {
  const { default: def } = await loadPlugin();
  const rule = rulesOf(def.styles).find(r => r.selectors.includes('.message.hp-mention-hit'));
  // The reader's Off and Colored text looks (Settings, Official messages)
  // set the row's background and bar, and outweigh a row's own classes.
  const looks = rulesOf(fs.readFileSync(path.join(ROOT, 'public/css/style-messages.css'), 'utf8'))
    .filter(r => /background:/.test(r.declarations) && /box-shadow:/.test(r.declarations))
    .flatMap(r => r.selectors.filter(s => /^:root\[data-official-style="(off|text)"\] \.message(-compact)?\.message-highlighted$/.test(s)));
  assert.equal(looks.length, 4, looks.join(', '));
  // A selector for an official row under any look, as heavy as theirs; the
  // plugin's style sheet is added later in the page, so it wins.
  const official = rule.selectors.filter(s => s.startsWith(':root[data-official-style] ') && s.includes('.message-highlighted') && s.endsWith('.hp-mention-hit'));
  assert.equal(official.length, 1, rule.selectors.join(', '));
  for (const look of looks) assert.ok(weight(official[0]) >= weight(look), `${official[0]} against ${look}`);
  assert.ok(weight(official[0]) > weight('.message.hp-mention-hit'));
});
