'use strict';

// The built-in plugins in public/js/plugins/: the catalog in plugin-runtime.js
// matches the modules, and each plugin's own logic does what it says.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'public/js/plugins');
const load = (file) => import(path.join(DIR, file));

// One of the app's mixins from public/js/modules, run with the given globals.
function appModule(name, globals) {
  const context = vm.createContext({ module: { exports: {} }, console, ...globals });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/modules', name), 'utf8').replace(/^import .*$/gm, '').replace(/^export default/m, 'module.exports ='), context, { filename: name });
  return context.module.exports;
}

function catalog() {
  const context = vm.createContext({
    console, localStorage: { getItem: () => null, setItem() {} },
    document: { addEventListener() {} }, setTimeout, clearTimeout,
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/js/plugin-runtime.js'), 'utf8'), context);
  return JSON.parse(JSON.stringify(context.HavenPlugins.catalog));
}

test('every catalog entry has its module, with the same id and a form only when it has settings to show', async () => {
  const entries = catalog();
  assert.equal(entries.length, 17);
  const files = fs.readdirSync(DIR).filter(file => file.endsWith('.js') && file !== 'settings-ui.js');
  assert.deepEqual(files.sort(), entries.map(entry => entry.file).sort(), 'no module without an entry, no entry without a module');
  for (const entry of entries) {
    const def = (await load(entry.file)).default;
    assert.equal(def.id, entry.id, `${entry.file} exports ${def.id}`);
    const visible = Object.values(def.settings || {}).filter(s => s.type !== 'json' && !s.hidden);
    assert.equal(entry.settings, visible.length > 0, `${entry.id}: the settings flag matches the form`);
    for (const [key, schema] of Object.entries(def.settings || {})) {
      assert.ok(['boolean', 'string', 'number', 'slider', 'select', 'json'].includes(schema.type), `${entry.id}.${key} has a known type`);
      if (schema.type !== 'json') assert.equal(typeof schema.label, 'string', `${entry.id}.${key} has a label`);
      if (schema.type === 'select') assert.ok(schema.options.some(o => o.value === schema.default), `${entry.id}.${key} defaults to one of its options`);
    }
    for (const cmd of def.commands || []) assert.match(cmd.name, /^[a-z0-9][a-z0-9_-]{0,31}$/);
  }
});

test('the English catalog names each plugin as the runtime does', () => {
  const english = JSON.parse(fs.readFileSync(path.join(ROOT, 'public/locales/en.json'), 'utf8')).plugins;
  for (const entry of catalog()) {
    assert.equal(english[entry.id]?.name, entry.name, `${entry.id} name`);
    assert.equal(english[entry.id]?.description, entry.description, `${entry.id} description`);
  }
});

test('no plugin command takes the name of one of Haven\'s own', async () => {
  const app = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const core = new Set([...app.matchAll(/cmd:\s*'([^']+)'/g)].map(m => m[1]));
  for (const entry of catalog()) {
    for (const cmd of (await load(entry.file)).default.commands || []) assert.equal(core.has(cmd.name), false, `/${cmd.name}`);
  }
});

test('Clear URLs removes trackers and leaves everything else as typed', async () => {
  const { cleanText, cleanUrl } = await load('clear-urls.js');
  assert.equal(cleanText('see https://example.com/a?utm_source=x&id=5&fbclid=abc#top.'), 'see https://example.com/a?id=5#top.');
  assert.equal(cleanText('(https://youtu.be/xyz?si=TRACK)'), '(https://youtu.be/xyz)');
  assert.equal(cleanUrl('https://example.com/?si=keep'), 'https://example.com/?si=keep', 'si is only a tracker on the sites that use it');
  assert.equal(cleanUrl('https://en.wikipedia.org/wiki/Foo_(bar)?utm_medium=x'), 'https://en.wikipedia.org/wiki/Foo_(bar)');
  assert.equal(cleanText('`https://a.com/?utm_source=x` https://a.com/?utm_source=x'), '`https://a.com/?utm_source=x` https://a.com/');
  assert.equal(cleanUrl('https://a.com/?q=a%20b&gclid=1'), 'https://a.com/?q=a%20b', 'the rest of the query keeps its encoding');
  const extra = (key) => key === 'campaign' || key.startsWith('ref_');
  assert.equal(cleanUrl('https://a.com/?campaign=1&ref_x=2&keep=3', extra), 'https://a.com/?keep=3');
  assert.equal(cleanText('||https://x.com/u/status/1?s=20&t=abc||'), '||https://x.com/u/status/1||');
});

test('Text Replace applies plain and regular-expression rules outside code', async () => {
  const { parseRules, applyRules } = await load('text-replace.js');
  const errors = [];
  const rules = parseRules('teh => the\n/\\bomw\\b/i => on my way\nno arrow here\n/(unclosed/ => x\n/(\\w+)@home/ => $1 at home', find => errors.push(find));
  assert.equal(rules.length, 3);
  assert.deepEqual(errors, ['/(unclosed/']);
  assert.equal(applyRules('teh cat, OMW, bob@home', rules), 'the cat, on my way, bob at home');
  assert.equal(applyRules('teh `teh` teh', rules), 'the `teh` the');
  assert.equal(applyRules('teh `teh`', rules, { skipCode: false }), 'the `the`');
});

test('Message Tags reads and writes the #name text format', async () => {
  const { parseTags, serializeTags } = await load('message-tags.js');
  const tags = parseTags('ignored\n#Hello\nHi there!\n\n#rules\n1. Be kind\n2. # not a header\n#empty\n');
  assert.deepEqual([...tags], [['hello', 'Hi there!'], ['rules', '1. Be kind\n2. # not a header']]);
  assert.deepEqual(parseTags(serializeTags(tags)), tags);
});

test('Message Tags commands send, add, list and remove snippets', async () => {
  const def = (await load('message-tags.js')).default;
  const settings = { tags: '' };
  const toasts = [];
  const ctx = { settings, toast: (m, type) => toasts.push([m, type]), t: (key, fallback, vars = {}) => fallback.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k]) };
  const run = (arg) => def.commands[0].execute(arg, ctx);
  assert.equal(run('add greet Hello\nand welcome'), '');
  assert.equal(settings.tags, '#greet\nHello\nand welcome');
  assert.equal(run('greet'), 'Hello\nand welcome');
  assert.equal(run('greet extra words'), 'Hello\nand welcome\nextra words');
  assert.equal(run('list'), '');
  assert.equal(toasts.at(-1)[0], 'Tags: greet');
  assert.equal(run('add bad!name text'), '');
  assert.equal(toasts.at(-1)[1], 'error');
  assert.equal(run('remove greet'), '');
  assert.equal(settings.tags, '');
  assert.equal(run('greet'), '');
  assert.match(toasts.at(-1)[0], /no tag named greet/);
});

test('More Kaomoji commands put the kaomoji after your text', async () => {
  const { KAOMOJI, default: def } = await load('more-kaomoji.js');
  const bear = def.commands.find(cmd => cmd.name === 'bear');
  assert.equal(bear.execute(''), KAOMOJI.bear);
  assert.equal(bear.execute('hello'), `hello ${KAOMOJI.bear}`);
  for (const face of Object.values(KAOMOJI)) {
    assert.doesNotMatch(face, /\*|__|~~|\|\||==/, `${face} would be read as formatting`);
  }
});

test('Unindent removes only the indentation every line of a block shares', async () => {
  const { unindent } = await load('unindent.js');
  assert.equal(unindent('look:\n```js\n    if (a) {\n      b();\n    }\n```'), 'look:\n```js\nif (a) {\n  b();\n}\n```');
  assert.equal(unindent('```\n  a\n\n  b\n```'), '```\na\n\nb\n```', 'blank lines do not count');
  assert.equal(unindent('    not a block'), '    not a block');
});

test('Keyword Notify matches whole words and regular expressions', async () => {
  const { compileKeywords } = await load('keyword-notify.js');
  const errors = [];
  const rules = compileKeywords('cat\nRelease Night\n/v\\d+\\.\\d+/\n/(bad/', {}, line => errors.push(line));
  const hit = (text) => rules.some(rule => rule.test(text));
  assert.equal(rules.length, 3);
  assert.deepEqual(errors, ['/(bad/']);
  assert.equal(hit('my CAT sleeps'), true);
  assert.equal(hit('category'), false);
  assert.equal(hit('see you at release night!'), true);
  assert.equal(hit('shipping V4.2 today'), true, 'regular expressions follow the case setting too');
  const exact = compileKeywords('Cat', { caseSensitive: true, wholeWord: false });
  assert.equal(exact[0].test('Category'), true);
  assert.equal(exact[0].test('cat'), false);
});

test('Anonymise File Names keeps a plain extension and nothing of the name', async () => {
  const { newName } = await load('anonymise-file-names.js');
  const random = newName({ name: 'Jane Doe passport.JPG', type: 'image/jpeg' }, 'random', 12);
  assert.match(random, /^[A-Za-z0-9]{12}\.jpg$/);
  assert.match(newName({ name: 'scan.pdf' }, 'timestamp'), /^\d{8}_\d{6}\.pdf$/);
  assert.equal(newName({ name: 'holiday.png', type: 'image/png' }, 'generic'), 'image.png');
  assert.equal(newName({ name: 'notes', type: 'text/plain' }, 'generic'), 'file');
  assert.match(newName({ name: 'x.<script>' }, 'random', 6), /^[A-Za-z0-9]{6}$/, 'an odd extension is dropped');
});

test('Anonymise File Names also renames files put in a forum post or a scheduled message', async () => {
  const def = (await load('anonymise-file-names.js')).default;
  const HavenPlugins = { transformFiles: (files) => Array.from(files).map(file => def.transformFile(file, { settings: { method: 'generic' } })) };
  const globals = { HavenPlugins, File, FormData, Event, t: key => key };
  const app = Object.assign({}, ...['app-attachments.js', 'app-forum.js', 'app-schedule-files.js'].map(name => appModule(name, globals)));
  const picked = () => new File(['%PDF'], 'Jane_Doe_passport.pdf', { type: 'application/pdf' });
  const uploaded = [];
  Object.assign(app, {
    channels: [], _scheduleFiles: [], _showToast() {}, _renderScheduleFiles() {}, _uploadCapMb: () => 25, _formatFileSize: () => '4 B',
    _uploadWithProgress: async (url, fd) => {
      const file = fd.get('file');
      uploaded.push(file.name);
      return { url: '/uploads/a.pdf', originalName: file.name, fileSize: file.size };
    },
  });
  const body = { value: '', dataset: {}, isConnected: true, selectionStart: 0, setSelectionRange() {}, focus() {}, dispatchEvent() {} };
  await app._forumUploadIntoBody([picked()], body, 'ffffffff');
  assert.deepEqual(uploaded, ['file.pdf'], 'the forum upload sends the new name');
  assert.equal(body.value, '[file:file.pdf](/uploads/a.pdf|4 B)\n');
  app._addScheduleFiles([picked()]);
  assert.deepEqual(app._scheduleFiles.map(file => file.name), ['file.pdf'], 'Send later queues the renamed file');
});

// The boxes that send text (the message box, a thread, the DM pop-out, New
// Post and Edit post, Send later) with the given plugin runtime and just
// enough of the app around them. What they emit lands in `sent`, and what
// the DM pop-out encrypts in `encrypted`.
function sendBoxes(HavenPlugins) {
  const el = (value = '') => ({ value, checked: false, dataset: {}, style: {}, on: {}, addEventListener(type, fn) { this.on[type] = fn; }, focus() {}, dispatchEvent() {}, remove() { this.removed = true; } });
  const els = {};
  const windows = [];
  const document = {
    getElementById: id => els[id] || null,
    createElement: () => { const kids = {}; const win = { ...el(), querySelector: sel => (kids[sel] ||= el()), querySelectorAll: () => [] }; windows.push(win); return win; },
    body: { appendChild() {} },
  };
  const globals = { HavenPlugins, document, Event, t: key => key };
  const app = Object.assign({}, ...['app-messages.js', 'app-threads.js', 'app-pip-panels.js', 'app-forum.js', 'app-composer.js'].map(name => appModule(name, globals)));
  const sent = [];
  const encrypted = [];
  Object.assign(app, {
    user: { id: 1 }, currentChannel: 'cccccccc', socket: { connected: true, emit: (event, data) => sent.push([event, data]) }, notifications: { play() {} },
    channels: [{ code: 'cccccccc', is_dm: 0 }, { code: 'dddddddd', is_dm: 1, dm_target: { id: 2 } }],
    _silentSplit: content => ({ content, silent: false }), _destructField: () => ({}), _highlightDefault: () => false, _autoEmoteWords: text => text,
    _setHighlightArmed() {}, _setSilentArmed() {}, _clearReply() {}, _hideMentionDropdown() {}, _hideSlashDropdown() {}, _clearDMPiPReply() {},
    _dmSendGate: async () => ({ partner: 'bob' }), _e2eEncryptText: async (partner, text) => { encrypted.push(text); return 'ciphertext'; },
    _forumTagsOf: () => [], _forumDraftGet: () => null, _forumDraftKeep() {}, _forumComposerThumbs() {}, _escapeHtml: text => text,
    _schScope: () => 'sch', _tsmBuildDate: () => new Date(Date.now() + 3600000),
    _scheduleFieldsWired: true, _scheduleFilesReset() {}, _seedScheduleFields() {}, _loadScheduledList() {}, _fmtDateTime: String, _schedulePreviewText: String,
  });
  return { app, el, els, windows, sent, encrypted };
}

test('Send and edit plugins run in every box that sends text, before a DM is encrypted', async () => {
  const urls = (await load('clear-urls.js')).default;
  // The runtime's answers (plugin-runtime.js); /tag add does its work and posts nothing.
  const { app, el, els, windows, sent, encrypted } = sendBoxes({
    beforeSend: (msg) => Promise.resolve(msg.content.startsWith('/tag add') ? { cancel: true, handled: true } : (urls.onBeforeSend(msg), { content: msg.content })),
    beforeEdit: (msg) => { urls.onBeforeEdit(msg); return Promise.resolve({ content: msg.content }); },
  });
  const link = 'https://example.com/a?utm_source=x&id=1';
  const clean = 'https://example.com/a?id=1';

  els['message-input'] = el(`box ${link}`);
  await app._sendMessage();
  els['thread-input'] = el(`thread ${link}`);
  app._activeThreadParent = 7;
  await app._sendThreadMessage();
  els['dm-pip-input'] = el(`dm ${link}`);
  app._activeDMPip = 'dddddddd';
  app._sendDMPiPMessage();
  await new Promise(resolve => setTimeout(resolve, 0));
  app._openForumComposer();
  windows[0].querySelector('#forum-post-body').value = `post ${link}`;
  await windows[0].querySelector('#forum-post-go').on.click();
  app._openForumComposer({ id: 9, user_id: 1, title: 'Links', content: 'old', tags: [] });
  windows[1].querySelector('#forum-post-body').value = `edit ${link}`;
  await windows[1].querySelector('#forum-post-go').on.click();
  els['schedule-text'] = el(`later ${link}`);
  await app._submitSchedule();
  assert.deepEqual(sent.filter(([event]) => event !== 'set-topic-meta').map(([event, data]) => [event, data.content]), [
    ['send-message', `box ${clean}`],
    ['send-thread-message', `thread ${clean}`],
    ['send-message', 'ciphertext'],
    ['send-message', `post ${clean}`],
    ['edit-message', `edit ${clean}`],
    ['schedule-message', `later ${clean}`],
  ]);
  assert.deepEqual(encrypted, [`dm ${clean}`], 'the DM pop-out encrypts the cleaned text');

  sent.length = 0;
  els['thread-input'].value = '/tag add hi Hello';
  await app._sendThreadMessage();
  assert.deepEqual(sent, [], 'a plugin command that posts nothing sends nothing from a thread');
  assert.equal(els['thread-input'].value, '', 'and empties the box');
});

test('Send later runs the send plugins once, and a refused forum edit saves nothing', async () => {
  const replace = (await load('text-replace.js')).default;
  // A rule whose replacement holds what it finds shows a second pass.
  const ctx = { settings: { rules: 'Haven => Haven™', skipCode: true }, warn() {} };
  replace.start(ctx);
  const channels = [];
  const { app, el, els, windows, sent } = sendBoxes({
    beforeSend: (msg) => { channels.push(msg.channel); replace.onBeforeSend(msg, ctx); return Promise.resolve({ content: msg.content }); },
    beforeEdit: () => Promise.resolve({ cancel: true }),
  });
  Object.assign(els, { 'schedule-modal': el(), 'schedule-save': el(), 'schedule-text': el(), 'message-input': el('/schedule Haven rocks') });
  await app._sendMessage();
  assert.equal(els['schedule-text'].value, 'Haven rocks', '/schedule opens Send later with the text as typed');
  await app._submitSchedule();
  const edit = { ...el(), dataset: { act: 'edit' }, closest: () => ({ dataset: { id: '3' } }) };
  els['schedule-list'] = { querySelectorAll: () => [edit] };
  app._renderScheduledList([{ id: 3, content: 'Haven™ rocks', sendAt: '2030-01-01T00:00:00.000Z', channelCode: 'eeeeeeee' }]);
  edit.on.click();
  await app._submitSchedule();
  edit.on.click();
  els['schedule-text'].value = 'Haven rolls';
  await app._submitSchedule();
  assert.deepEqual(sent.map(([event, data]) => [event, data.content]), [
    ['schedule-message', 'Haven™ rocks'],
    ['update-scheduled-message', 'Haven™ rocks'],
    ['update-scheduled-message', 'Haven™ rolls'],
  ], 'once for /schedule, not again for a new time, and again for new text');
  assert.deepEqual(channels, ['cccccccc', 'eeeeeeee'], 'each pass is told the channel the message goes to');

  sent.length = 0;
  app._openForumComposer({ id: 9, user_id: 1, title: 'Old', content: 'old', tags: [] });
  windows[0].querySelector('#forum-post-title').value = 'New';
  windows[0].querySelector('#forum-post-body').value = 'new';
  await windows[0].querySelector('#forum-post-go').on.click();
  assert.deepEqual(sent, [], 'a refused edit saves neither the body nor the title');
  assert.ok(!windows[0].removed, 'and leaves the window open');
  replace.stop();
});

test('Call Timer and Voice Narrator format what they show and say', async () => {
  const { formatElapsed } = await load('call-timer.js');
  assert.equal(formatElapsed(0), '0:00');
  assert.equal(formatElapsed(65_000), '1:05');
  assert.equal(formatElapsed(3_725_000), '1:02:05');
  const { phrase } = await load('vc-narrator.js');
  assert.equal(phrase('{{user}} joined', 'Sam'), 'Sam joined');
  assert.equal(phrase('Hi {{ user }}!', 'Sam'), 'Hi Sam!');
  assert.equal(phrase('', 'Sam'), '');
});

test('Silent Typing hides typing where it was asked to', async () => {
  const def = (await load('silent-typing.js')).default;
  const typing = (where, dm) => def.onTyping({ dm }, { settings: { where } });
  assert.equal(typing('everywhere', false), false);
  assert.equal(typing('everywhere', true), false);
  assert.equal(typing('channels', false), false);
  assert.equal(typing('channels', true), true);
  assert.equal(typing('dms', true), false);
  assert.equal(typing('dms', false), true);
});

test('View Raw copies with the app\'s copy: Haven Desktop\'s clipboard first, and a word when it fails', async () => {
  const def = (await load('view-raw.js')).default;
  const copied = [];
  const toasts = [];
  const window = { havenDesktop: { clipboardWriteText: async (text) => { copied.push(text); return { ok: true }; } } };
  // No clipboard API and a refused select-and-copy, as in a Desktop page.
  const document = { body: { appendChild() {} }, createElement: () => ({ style: {}, focus() {}, select() {}, remove() {} }), execCommand: () => false };
  const app = appModule('app-ui.js', { window, navigator: {}, document, t: key => key });
  app._showToast = (message, type) => toasts.push([message, type]);
  const ctx = { app, toast: (message, type) => app._showToast(message, type), t: (key, fallback) => fallback };
  const copyRaw = async () => {
    def.messageMenu({ id: 5, content: '**bold** `code`' }, ctx).find(item => item.label === 'Copy raw text').action();
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  await copyRaw();
  assert.deepEqual(copied, ['**bold** `code`'], 'Desktop\'s clipboard gets the text as typed');
  assert.deepEqual(toasts, [['Copied the raw text', 'success']]);
  delete window.havenDesktop;
  await copyRaw();
  assert.deepEqual(toasts.at(-1), ['common.copy_failed', 'error'], 'a copy that did not work says so');
});

// Last Channel with a stub app. Its switchChannel sets currentChannel at once,
// as the real one does before its first await. The page is in view unless
// `page` says otherwise; `desktop` stands for window.havenDesktop.
function lastChannelApp(t, { channels = [], saved = {}, storage = null, page = {}, desktop, ...state } = {}) {
  const store = new Map(Object.entries(saved));
  global.localStorage = storage || {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
  };
  const document = { hidden: false, focused: true, hasFocus() { return this.focused; }, ...page };
  const window = { havenDesktop: desktop };
  Object.assign(global, { document, window });
  t.after(() => { delete global.localStorage; delete global.document; delete global.window; });
  const switched = [];
  const app = {
    user: { id: 7 }, channels, currentChannel: null, ...state,
    switchChannel(code) { switched.push(code); this.currentChannel = code; return Promise.resolve(); },
  };
  const listeners = [];
  const ctx = {
    app,
    // As the Patcher does it: an after hook runs once the method has returned.
    patch: {
      after(obj, method, fn) {
        const original = obj[method];
        obj[method] = function (...args) { const out = original.apply(this, args); fn.call(this, args, out); return out; };
      },
    },
    onSocket: (event, fn) => listeners.push(['socket', event, fn]),
    on: (target, event, fn) => listeners.push([target, event, fn]),
  };
  const fire = (event, target = 'socket') => {
    for (const [on, name, fn] of listeners) if (on === target && name === event) fn();
  };
  return { app, ctx, store, switched, fire, document, window };
}

test('Last Channel remembers the channel or DM you open, per account and by id', async (t) => {
  const def = (await load('last-channel.js')).default;
  const env = lastChannelApp(t, { channels: [{ id: 3, code: 'aaaa1111' }, { id: 4, code: 'bbbb2222', is_dm: 1 }] });
  def.start(env.ctx);
  assert.deepEqual(env.switched, [], 'nothing saved yet: the welcome screen stays');
  env.app.switchChannel('bbbb2222');
  assert.equal(env.store.get('haven_last_channel_7'), '4');
  env.app.switchChannel('cccc3333');
  assert.equal(env.store.get('haven_last_channel_7'), '4', 'a code missing from the list is not remembered');

  const blocked = () => { throw new Error('SecurityError'); };
  const privateMode = lastChannelApp(t, { channels: [{ id: 3, code: 'aaaa1111' }], storage: { getItem: blocked, setItem: blocked } });
  def.start(privateMode.ctx);
  privateMode.app.switchChannel('aaaa1111');
  assert.deepEqual(privateMode.switched, ['aaaa1111'], 'blocked storage changes nothing else');
});

test('Last Channel reopens the saved channel at start, under its current code', async (t) => {
  const def = (await load('last-channel.js')).default;
  const rotated = lastChannelApp(t, { channels: [{ id: 3, code: 'dddd4444' }], saved: { haven_last_channel_7: '3' } });
  def.start(rotated.ctx);
  assert.deepEqual(rotated.switched, ['dddd4444']);
  const otherAccount = lastChannelApp(t, { channels: [{ id: 3, code: 'dddd4444' }], saved: { haven_last_channel_8: '3' } });
  def.start(otherAccount.ctx);
  assert.deepEqual(otherAccount.switched, [], 'another account\'s channel is not opened');
});

test('Last Channel waits for the first channel list when it starts before it, and reopens only once', async (t) => {
  const def = (await load('last-channel.js')).default;
  const env = lastChannelApp(t, { saved: { haven_last_channel_7: '3' } });
  def.start(env.ctx);
  assert.deepEqual(env.switched, []);
  env.app.channels = [{ id: 3, code: 'aaaa1111' }];
  env.fire('channels-list');
  assert.deepEqual(env.switched, ['aaaa1111']);
  env.app.currentChannel = null; // the channel was deleted under you
  env.fire('channels-list');     // and then the socket reconnected
  assert.deepEqual(env.switched, ['aaaa1111']);
});

test('Last Channel yields to a channel link, an invite, an open channel, and a channel you left', async (t) => {
  const def = (await load('last-channel.js')).default;
  const channels = [{ id: 3, code: 'aaaa1111' }, { id: 4, code: 'bbbb2222' }];
  const saved = { haven_last_channel_7: '3' };
  for (const state of [{ _channelLinkHandled: true }, { _inviteHandled: true }, { currentChannel: 'bbbb2222' }, { channels: [channels[1]] }]) {
    const env = lastChannelApp(t, { channels, saved, ...state });
    def.start(env.ctx);
    assert.deepEqual(env.switched, [], JSON.stringify(state));
  }
  // Started before the list: the app's own channels-list handler runs first
  // and takes the link from the address.
  const env = lastChannelApp(t, { saved });
  def.start(env.ctx);
  Object.assign(env.app, { channels, _channelLinkHandled: true });
  env.fire('channels-list');
  assert.deepEqual(env.switched, []);
});

test('Last Channel waits until Haven is in view, since opening a channel marks it read on every device', async (t) => {
  const def = (await load('last-channel.js')).default;
  const channels = [{ id: 3, code: 'aaaa1111' }];
  const saved = { haven_last_channel_7: '3' };
  // A tab restored in the background, or a Desktop server that is not on screen.
  const hidden = lastChannelApp(t, { saved, page: { hidden: true } });
  def.start(hidden.ctx);
  hidden.app.channels = channels;
  hidden.fire('channels-list');
  assert.deepEqual(hidden.switched, []);
  hidden.document.hidden = false;
  hidden.fire('visibilitychange', hidden.document);
  assert.deepEqual(hidden.switched, ['aaaa1111']);
  hidden.app.currentChannel = null;
  hidden.fire('visibilitychange', hidden.document);
  hidden.fire('focus', hidden.window);
  assert.deepEqual(hidden.switched, ['aaaa1111'], 'only once');

  // Haven Desktop started hidden at login: its page counts as seen only with focus.
  const desktop = lastChannelApp(t, { channels, saved, page: { focused: false }, desktop: { pageFocusFollowsWindow: true } });
  def.start(desktop.ctx);
  desktop.fire('channels-list');
  assert.deepEqual(desktop.switched, []);
  desktop.document.focused = true;
  desktop.fire('focus', desktop.window);
  assert.deepEqual(desktop.switched, ['aaaa1111']);

  // Older Desktop versions do not hand focus to the page, so there, as in the
  // app, a visible page is enough.
  const older = lastChannelApp(t, { channels, saved, page: { focused: false }, desktop: {} });
  def.start(older.ctx);
  assert.deepEqual(older.switched, ['aaaa1111']);
});

test('Last Channel, waiting for Haven to be in view, yields to what happened meanwhile', async (t) => {
  const def = (await load('last-channel.js')).default;
  const channels = [{ id: 3, code: 'aaaa1111' }, { id: 4, code: 'bbbb2222' }];
  const saved = { haven_last_channel_7: '3' };
  const opened = lastChannelApp(t, { channels, saved, page: { hidden: true } });
  def.start(opened.ctx);
  opened.app.switchChannel('bbbb2222'); // a tapped push in the phone apps
  opened.document.hidden = false;
  opened.fire('visibilitychange', opened.document);
  assert.deepEqual(opened.switched, ['bbbb2222']);
  for (const state of [{ _channelLinkHandled: true }, { _inviteHandled: true }]) {
    const env = lastChannelApp(t, { saved, page: { hidden: true } });
    def.start(env.ctx);
    Object.assign(env.app, { channels, ...state });
    env.fire('channels-list');
    env.document.hidden = false;
    env.fire('visibilitychange', env.document);
    assert.deepEqual(env.switched, [], JSON.stringify(state));
  }
});

test('Last Channel saves a channel opened before it started or before the list was in', async (t) => {
  const def = (await load('last-channel.js')).default;
  const channels = [{ id: 3, code: 'aaaa1111' }, { id: 9, code: 'iiii9999' }];
  const saved = { haven_last_channel_7: '3' };
  // The app opened a ?channel= link from the first list before this started.
  const link = lastChannelApp(t, { channels, saved, currentChannel: 'iiii9999', _channelLinkHandled: true });
  def.start(link.ctx);
  assert.deepEqual(link.switched, []);
  assert.equal(link.store.get('haven_last_channel_7'), '9');
  // The Android or iOS app opened a tapped push's channel before the list.
  const push = lastChannelApp(t, { saved });
  def.start(push.ctx);
  push.app.switchChannel('iiii9999');
  assert.equal(push.store.get('haven_last_channel_7'), '3', 'not in the list yet');
  push.app.channels = channels;
  push.fire('channels-list');
  assert.equal(push.store.get('haven_last_channel_7'), '9');
  assert.deepEqual(push.switched, ['iiii9999']);
  // On the welcome screen nothing is saved, so the saved channel stays.
  const welcome = lastChannelApp(t, { channels, saved: { haven_last_channel_7: '4' } });
  def.start(welcome.ctx);
  welcome.fire('channels-list');
  assert.equal(welcome.store.get('haven_last_channel_7'), '4');
});
