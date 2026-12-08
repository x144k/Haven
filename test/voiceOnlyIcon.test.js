'use strict';

/**
 * A voice-only channel (voice on, text and media off) shows 🔊 before its
 * name instead of '#', as a voice channel does on Discord: in the sidebar, in
 * Ctrl+K (test/quickSwitcher.test.js) and in the channel type editor's
 * sidebar preview.
 *
 *   node --test test/voiceOnlyIcon.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULES = path.join(__dirname, '..', 'public', 'js', 'modules');
const CHANNELS_SRC = fs.readFileSync(path.join(MODULES, 'app-channels.js'), 'utf8');
const TYPES_SRC = fs.readFileSync(path.join(MODULES, 'app-channel-types.js'), 'utf8');

const voiceOnly = (extra) => ({ voice_enabled: 1, text_enabled: 0, media_enabled: 0, ...extra });

// Any element: every property is another such element, every call returns one.
function anyElement() {
  return new Proxy(function () {}, {
    get(target, key) {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === Symbol.iterator) return function* () {};
      if (key === 'length') return 0;
      if (!(key in target)) target[key] = anyElement();
      return target[key];
    },
    set(target, key, value) { target[key] = value; return true; },
    apply: () => anyElement(),
  });
}

function channelsApp(channels) {
  const rows = [];
  const list = anyElement();
  list.appendChild = (el) => rows.push(el);
  const context = vm.createContext({
    module: { exports: {} }, console, t: (k) => k, window: {},
    document: {
      getElementById: (id) => (id === 'channel-list' ? list : id === 'dm-list' ? null : anyElement()),
      createElement: () => anyElement(),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setTimeout() {}, clearTimeout() {},
  });
  vm.runInContext(CHANNELS_SRC.replace(/^export default/m, 'module.exports ='), context);
  const base = Object.assign(Object.create(context.module.exports), {
    channels, currentChannel: null, user: { id: 1, isAdmin: false }, serverSettings: {},
    unreadCounts: {}, voiceCounts: {}, voiceChannelUsers: {},
    socket: { connected: true, emit() {} },
    _getHiddenChannels: () => [],
    _applyPersonalChannelOrder: (l) => l,
    _applyPersonalCategoryOrder: (l) => l,
    _mutedChannelList: () => [],
    _escapeHtml: (s) => s,
  });
  const app = new Proxy(base, {
    get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)),
  });
  // The sign each sidebar row draws before its name, by channel code.
  const signs = () => {
    rows.length = 0;
    app._renderChannels();
    const out = {};
    for (const el of rows) {
      const m = typeof el.innerHTML === 'string' && el.innerHTML.match(/class="channel-hash"[^>]*>([^<]*)</);
      if (m) out[el.dataset.code] = m[1];
    }
    return out;
  };
  return { app, signs };
}

test('_channelHash gives 🔊 for a voice-only channel and # for any other', () => {
  const { app } = channelsApp([
    voiceOnly({ code: 'voiceonl' }),
    { code: 'standard', voice_enabled: 1, text_enabled: 1, media_enabled: 1 },
    { code: 'mediavoi', voice_enabled: 1, text_enabled: 0, media_enabled: 1 },
    { code: 'nothing0', voice_enabled: 0, text_enabled: 0, media_enabled: 0 },
    voiceOnly({ code: 'dmdmdmdm', is_dm: 1 }),
  ]);
  assert.equal(app._channelHash({ code: 'voiceonl' }), '🔊');
  for (const code of ['standard', 'mediavoi', 'nothing0', 'dmdmdmdm']) {
    assert.equal(app._channelHash({ code }), '#', code);
  }
});

test('the sidebar draws 🔊 instead of # for a voice-only channel', () => {
  const { signs } = channelsApp([
    voiceOnly({ id: 1, code: 'lounge00', name: 'lounge' }),
    { id: 2, code: 'general0', name: 'general', voice_enabled: 1, text_enabled: 1, media_enabled: 1 },
    { id: 3, code: 'tempvoic', name: 'temp', is_temp_voice: 1, voice_enabled: 1, text_enabled: 1, media_enabled: 1 },
  ]);
  assert.deepEqual(signs(), { lounge00: '🔊', general0: '#', tempvoic: '🔊' });
});

test('the sidebar redraw follows Channel Functions: text back on brings # back', () => {
  const lounge = voiceOnly({ id: 1, code: 'lounge00', name: 'lounge' });
  const { signs } = channelsApp([lounge]);
  assert.equal(signs().lounge00, '🔊');
  lounge.text_enabled = 1;
  assert.equal(signs().lounge00, '#');
});

test('the speaker only replaces #: other channel icons and sub-channel arrows stay', () => {
  const { signs } = channelsApp([
    voiceOnly({ id: 1, code: 'nsfwvoic', name: 'late', is_nsfw: 1 }),
    voiceOnly({ id: 2, code: 'announce', name: 'news', notification_type: 'announcement' }),
    { id: 3, code: 'parent00', name: 'parent', voice_enabled: 1, text_enabled: 1, media_enabled: 1 },
    voiceOnly({ id: 4, code: 'subvoice', name: 'sub', parent_channel_id: 3 }),
  ]);
  assert.deepEqual(signs(), { nsfwvoic: '🔞', announce: '📢', parent00: '#', subvoice: '↳' });
});

// ── Channel type editor: its "In the sidebar" preview ────────────────

function typeEditor(type) {
  const els = {};
  const el = () => ({ value: '', textContent: '', style: {}, classList: { toggle() {} }, addEventListener() {}, focus() {} });
  const boxes = [];
  const overlay = {
    style: {}, addEventListener() {},
    querySelector: (sel) => (els[sel] ||= el()),
    querySelectorAll: (sel) => (sel === '.ct-fn input' ? boxes : []),
  };
  const document = { createElement: () => overlay, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {} };
  const context = vm.createContext({ module: { exports: {} }, t: (k) => k, document, setTimeout() {} });
  vm.runInContext(TYPES_SRC.replace(/^export default/m, 'module.exports ='), context);
  const a = Object.create(context.module.exports);
  a._escapeHtml = (s) => String(s);
  // One checkbox per function, as the editor's rows have.
  for (const fn of ['text', 'media', 'voice']) {
    const box = { checked: false, listeners: {}, addEventListener(type, f) { this.listeners[type] = f; }, closest: () => ({ dataset: { fn } }) };
    boxes.push(box);
  }
  a._openChannelTypeEditor(type);
  return {
    // The markup's own '#' until sync() sets it.
    hash: () => els['.ct-preview-hash']?.textContent ?? '#',
    set(fn, on) { const box = boxes.find(b => b.closest().dataset.fn === fn); box.checked = on; box.listeners.change(); },
  };
}

test('the type editor previews 🔊 for a voice-only type and # otherwise', () => {
  const fns = (extra) => ({ text: 1, media: 1, reactions: 1, read_only: 0, voice: 1, streams: 1, music: 1, soundboard: 1, ...extra });
  assert.equal(typeEditor({ id: 1, name: 'Voice only', icon: '🔊', functions: fns({ text: 0, media: 0 }) }).hash(), '🔊');
  assert.equal(typeEditor({ id: 2, name: 'Text only', icon: '💬', functions: fns({ voice: 0 }) }).hash(), '#');
  assert.equal(typeEditor({ id: 3, name: 'Nothing', icon: '?', functions: fns({ text: 0, media: 0, voice: 0 }) }).hash(), '#');
  assert.equal(typeEditor(null).hash(), '#', 'a new type starts with text on');
});

test('the type editor preview changes as the functions are ticked', () => {
  const editor = typeEditor(null);
  editor.set('text', false);
  assert.equal(editor.hash(), '#', 'pictures and files are still on');
  editor.set('media', false);
  assert.equal(editor.hash(), '🔊');
  editor.set('voice', false);
  assert.equal(editor.hash(), '#');
});
