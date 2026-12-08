'use strict';

// Let @mentions through muted channels (Settings > Sounds, preference
// mentions_through_mute). Off, a muted channel stays silent, pings
// included, as before. On, a message there that pings you still sounds
// and pops up, and @yourname or a reply to you also counts on the @
// button, while everything else stays quiet. A muted DM stays quiet
// either way. The real new-message, pop-up, thread and @ button code runs
// here on a muted channel.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

function makeApp({ through = false, mutedCodes = ['memes', 'dmmuted0'], currentChannel = 'general', hidden = false } = {}) {
  const store = { haven_muted_channels: JSON.stringify(mutedCodes) };
  const emitted = [];
  const popups = [];
  const context = vm.createContext({
    module: { exports: {} }, console, setTimeout, clearTimeout, URLSearchParams, t: (key) => key,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    document: { hidden, visibilityState: hidden ? 'hidden' : 'visible', hasFocus: () => !hidden, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    // Haven Desktop's pop-up, the end of _fireNativeNotification.
    window: { havenDesktop: { notify: (title, body, o) => popups.push(o.channelCode) } },
  });
  const methods = {};
  for (const file of ['app-socket-channels.js', 'app-server-mute.js', 'app-channel-unread.js', 'app-thread-unread.js', 'app-mentions.js', 'app-utilities.js']) {
    context.module = { exports: {} };
    vm.runInContext(`(function () {\n${read(`public/js/modules/${file}`).replace(/^export default/m, 'module.exports =')}\n})();`, context);
    Object.assign(methods, context.module.exports);
  }
  const handlers = {};
  const sounds = [];
  const threadBells = [];
  const base = {
    ...methods,
    socket: { on: (ev, h) => { handlers[ev] = h; }, emit: (...args) => emitted.push(args), off() {} },
    channels: [
      { code: 'general', name: 'general', is_dm: 0 },
      { code: 'memes', name: 'memes', is_dm: 0 },
      { code: 'dmmuted0', name: 'DM', is_dm: 1 },
    ],
    user: { id: 1, username: 'ann', roles: [{ id: 7, name: 'Mods' }] },
    currentChannel,
    unreadCounts: {},
    serverSettings: {},
    userStatus: 'online',
    _userPrefs: through ? { mentions_through_mute: 'true' } : {},
    _activeDMPip: null,
    _noMoreFuture: true,
    _coupledToBottom: true,
    _dmPublicKeys: {},
    _mentionableRoles: [{ id: 7, name: 'Mods' }],
    _threadUnread: new Map(),
    _unseenMentions: [],
    _serverMuteReady: false,
    _pushSubscription: null,
    notifications: {
      play: (kind) => sounds.push(kind), speak() {},
      enabled: false, mentionsEnabled: true, repliesEnabled: true, dmEnabled: true, roleMentionsEnabled: true, popupAllowed: () => true,
    },
    _dmSortMode: () => 'alpha',
    _getNickname: (id, name) => name,
    _maskSpoilers: (s) => s,
    _mentionsPersist: () => {},
    _mentionsSeenUpTo: () => 0,
    _recordThreadMention: (code, parentId) => threadBells.push([code, parentId]),
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  base._listenChannelsAndMessages.call(app);
  let nextId = 100;
  const send = (channelCode, content, extra = {}) =>
    handlers['new-message']({ channelCode, message: { id: nextId++, user_id: 2, username: 'bob', content, ...extra } });
  // The channels counted on the @ button.
  const counted = () => app._unseenMentions.map(m => m.c);
  return { app, base, send, sounds, popups, counted, threadBells, emitted, handlers, context };
}

test('off by default: a muted channel stays silent for a mention, as before', async () => {
  const { send, sounds, popups, counted } = makeApp();
  await send('memes', 'hey @ann look');
  await send('memes', '@everyone meeting');
  await send('memes', 'ok', { replyContext: { user_id: 1 } });
  assert.deepEqual(sounds, []);
  assert.deepEqual(popups, []);
  assert.deepEqual(counted(), []);
});

test('on: a mention in a muted channel sounds, pops up and counts on the @ button', async () => {
  const { send, sounds, popups, counted } = makeApp({ through: true });
  await send('memes', 'hey @ann look');
  assert.deepEqual(sounds, ['mention']);
  assert.deepEqual(popups, ['memes']);
  assert.deepEqual(counted(), ['memes']);
});

test('on: @everyone, @here, a role you hold and a reply to you come through too', async () => {
  const { send, sounds, counted } = makeApp({ through: true });
  await send('memes', '@everyone meeting');
  await send('memes', '@here standup');
  await send('memes', 'ping @Mods');
  await send('memes', 'sounds good', { replyContext: { user_id: 1 } });
  assert.deepEqual(sounds, ['mention', 'mention', 'mention', 'reply']);
  assert.deepEqual(counted(), ['memes'], 'the @ button counts the reply, as in any other channel');
});

test('on: an ordinary message in a muted channel still makes no sound or pop-up', async () => {
  const { send, sounds, popups, counted } = makeApp({ through: true });
  await send('memes', 'just chatting');
  await send('memes', 'hi @annabel');
  await send('memes', 'mail ann@example.com');
  assert.deepEqual(sounds, []);
  assert.deepEqual(popups, []);
  assert.deepEqual(counted(), []);
});

test('on: a muted DM stays quiet, even for a mention', async () => {
  const { send, sounds, popups } = makeApp({ through: true });
  await send('dmmuted0', 'psst @ann');
  assert.deepEqual(sounds, []);
  assert.deepEqual(popups, []);
});

test('on: the open muted channel, in a hidden window, lets a ping through and nothing else', async () => {
  const { send, sounds, popups, counted } = makeApp({ through: true, currentChannel: 'memes', hidden: true });
  await send('memes', 'just chatting');
  await send('memes', 'hey @ann');
  assert.deepEqual(sounds, ['mention']);
  assert.deepEqual(popups, ['memes']);
  assert.deepEqual(counted(), ['memes']);
  const off = makeApp({ currentChannel: 'memes', hidden: true });
  await off.send('memes', 'hey @ann');
  assert.deepEqual([off.sounds, off.popups, off.counted()], [[], [], []], 'off, the open muted channel stays silent');
});

test('the pop-up for a muted channel shows only a ping, and only when let through', () => {
  for (const [through, opts, shown] of [[false, { isMention: true }, 0], [true, { isMention: true }, 1], [true, { isReply: true }, 1], [true, null, 0]]) {
    const { app, popups } = makeApp({ through });
    app._fireNativeNotification({ id: 1, user_id: 2, username: 'bob', content: 'x' }, 'memes', opts);
    assert.equal(popups.length, shown, JSON.stringify({ through, opts }));
  }
});

test('a thread reply that mentions you in a muted channel sounds and rings the bell only when let through', () => {
  const reply = { parentId: 50, channelCode: 'memes', message: { id: 51, user_id: 2, username: 'bob', content: 'hey @ann' } };
  const off = makeApp();
  off.base._onThreadReply.call(off.app, reply);
  assert.deepEqual([off.sounds, off.threadBells], [[], []]);
  const on = makeApp({ through: true });
  on.base._onThreadReply.call(on.app, reply);
  assert.deepEqual([on.sounds, on.threadBells], [['mention'], [['memes', 50]]]);
  on.base._onThreadReply.call(on.app, { parentId: 50, channelCode: 'memes', followerIds: [1], message: { id: 52, user_id: 2, content: 'chatter' } });
  assert.deepEqual(on.sounds, ['mention'], 'a reply in a thread you follow stays quiet in a muted channel');
});

test('mentions waiting in a muted channel count on the @ button at load only when let through', () => {
  const list = [{ code: 'memes', is_dm: 0, unreadMentionIds: [5, 6] }, { code: 'general', is_dm: 0, unreadMentionIds: [7] }];
  const off = makeApp({ currentChannel: 'elsewhere' });
  off.base._mentionsMerge.call(off.app, list);
  assert.deepEqual(off.counted(), ['general']);
  const on = makeApp({ through: true, currentChannel: 'elsewhere' });
  on.base._mentionsMerge.call(on.app, list);
  assert.deepEqual(on.counted(), ['memes', 'memes', 'general']);
});

test('the switch in Settings > Sounds starts off, saves on the account and follows it', () => {
  assert.match(read('public/app.html'), /<input type="checkbox" id="notif-mentions-through-mute">/);
  const { app, base, emitted, handlers, context, counted } = makeApp({ currentChannel: 'elsewhere' });
  const box = { checked: false, addEventListener: (ev, fn) => { box.onchange = fn; } };
  context.document.getElementById = (id) => (id === 'notif-mentions-through-mute' ? box : null);
  base._setupServerMute.call(app);
  // Made inside the page's own realm, so compared as plain JSON.
  const last = () => JSON.parse(JSON.stringify(emitted.at(-1)));
  box.checked = true;
  box.onchange();
  assert.deepEqual(last(), ['set-preference', { key: 'mentions_through_mute', value: 'true' }]);
  assert.equal(app._mentionsThroughMute(), true);
  box.checked = false;
  box.onchange();
  assert.deepEqual(last(), ['set-preference', { key: 'mentions_through_mute', value: 'false' }]);
  assert.equal(app._mentionsThroughMute(), false);
  // Another device turned it on: the account's preferences tick the box and
  // count the mentions the channel list brought before they arrived.
  app.channels[1].unreadMentionIds = [5];
  base._userPrefs = { mentions_through_mute: 'true' };
  handlers.preferences({ mentions_through_mute: 'true' });
  assert.equal(box.checked, true);
  assert.deepEqual(counted(), ['memes']);
});
