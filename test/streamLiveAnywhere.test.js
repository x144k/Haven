'use strict';

// Screen shares as members see them from anywhere in the app.
//
// - The client keeps one list of shares per voice room. It kept one for all
//   rooms, and every member hears the updates of every room they can see,
//   so someone joining voice in another of them wiped the viewer badges of
//   the share you were watching.
// - The red LIVE badge says "Click to watch". For a member not in that call
//   the click did nothing; now it joins the call first and the share opens.
// - The sidebar shows LIVE under a room to every member who sees the room,
//   not only to those already in its call.
//
//   node --test test/streamLiveAnywhere.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULES = ['app-socket-events.js', 'app-users.js', 'app-channel-unread.js', 'app-stream-tiles.js'];

function setup(document, extra = {}) {
  const context = vm.createContext({
    module: { exports: {} }, console, t: (key) => key, document,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    window: { innerWidth: 1000, innerHeight: 800 },
    requestAnimationFrame() {}, setTimeout() {}, clearTimeout() {},
  });
  // State the app sets up elsewhere, so the stub below leaves it alone.
  const base = {
    socket: { on() {}, emit() {} }, user: { id: 1 }, currentChannel: 'general',
    _lastVoiceUsers: null, _pendingStreamOffers: null, _acceptedStreams: null, _escapeHtml: (s) => String(s),
  };
  for (const name of MODULES) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', name), 'utf8');
    vm.runInContext(source.replace(/^export default/m, 'module.exports ='), context, { filename: name });
    Object.assign(base, context.module.exports);
  }
  Object.assign(base, extra);
  return new Proxy(base, {
    get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)),
  });
}

// Lists built inside the loaded modules, as plain values to compare.
const plain = (v) => JSON.parse(JSON.stringify(v));

const ALICE_LIVE = { sharerId: 5, sharerName: 'alice', viewers: [{ id: 6, username: 'bob' }] };

// Fake buttons for each element of `className` in an innerHTML string, with
// the data attributes of the voice user row it sits in.
function rowsWith(html, className) {
  return html.split('<div class="channel-voice-user').slice(1)
    .filter(row => row.includes(`class="${className}"`) || className === 'channel-voice-user')
    .map(row => {
      const listeners = {};
      const dataset = {
        userId: row.match(/data-user-id="(\d+)"/)[1],
        username: row.match(/data-username="([^"]*)"/)[1],
        isBot: 'false',
      };
      return {
        dataset,
        closest: () => ({ dataset }),
        addEventListener(type, fn) { listeners[type] = fn; },
        fire(type) { listeners[type]({ stopPropagation() {}, preventDefault() {} }); },
      };
    });
}

test('an update for one voice room keeps the viewers of a share in another', () => {
  const tile = {
    id: 'screen-tile-5', badge: null,
    querySelector: (sel) => (sel === '.stream-viewer-badge' ? tile.badge : null),
    appendChild(badge) { tile.badge = badge; badge.remove = () => { tile.badge = null; }; },
  };
  const grid = { querySelectorAll: (sel) => (sel === '.screen-share-tile' ? [tile] : []) };
  const handlers = {};
  const app = setup({
    getElementById: (id) => (id === 'screen-share-grid' ? grid : null),
    createElement: () => ({}),
    querySelector: () => null,
    querySelectorAll: () => [],
  }, {
    socket: { on: (event, handler) => { handlers[event] = handler; }, emit() {} },
    voice: { inVoice: true, currentChannel: 'gaming' },
  });
  app._listenFeatureEvents();

  handlers['stream-viewers-update']({ channelCode: 'gaming', streams: [ALICE_LIVE] });
  // Someone joins voice in another room, which sends that room's list.
  handlers['stream-viewers-update']({ channelCode: 'chill', streams: [] });

  assert.ok(tile.badge, 'the tile you watch keeps its viewer badge');
  assert.match(tile.badge.innerHTML, /👁<\/span> 1$/);
  assert.deepEqual(plain(app._streamsIn('gaming')), [ALICE_LIVE]);
  assert.deepEqual(plain(app._streamsIn('chill')), []);
  assert.deepEqual(plain(app._streamsIn(undefined)), []);
});

function watchSetup(voice, currentChannel) {
  const calls = [];
  const app = setup({ querySelector: () => null, getElementById: () => null }, {
    currentChannel,
    voice: {
      ...voice,
      _deliverScreenFromReceivers: () => false,
      requestScreenStream: (id) => calls.push(['request', id]),
      _watchForScreenStream: (id) => calls.push(['watchdog', id]),
    },
    switchChannel(code) { calls.push(['switch', code]); this.currentChannel = code; },
    _joinVoice() { calls.push(['join', this.currentChannel]); },
    // On a phone this shuts the drawer the click came from.
    _closeMobilePanels() { calls.push(['close panels']); },
  });
  return { app, calls };
}

test('LIVE in another room\'s list switches to it and joins its call', () => {
  const { app, calls } = watchSetup({ inVoice: false, currentChannel: null }, 'general');
  app._watchStream(5, 'gaming');
  assert.deepEqual(calls, [['switch', 'gaming'], ['join', 'gaming'], ['close panels']]);
  assert.ok(app._acceptedStreams.has(5), 'the share opens without the Join prompt when it arrives');
});

test('LIVE in the room on screen joins its call without switching, and closes the drawer', () => {
  // The voice panel lists the room on screen, so on a phone its LIVE lands
  // here, with no switch to close the drawer.
  const { app, calls } = watchSetup({ inVoice: false, currentChannel: null }, 'gaming');
  app._watchStream(5, 'gaming');
  assert.deepEqual(calls, [['join', 'gaming'], ['close panels']]);
});

test('LIVE while in another call joins this one, the way joining always moves you', () => {
  const { app, calls } = watchSetup({ inVoice: true, currentChannel: 'chill' }, 'chill');
  app._watchStream(5, 'gaming');
  assert.deepEqual(calls, [['switch', 'gaming'], ['join', 'gaming'], ['close panels']]);
});

test('LIVE in the call you are in asks the sharer for the stream, as before', () => {
  const { app, calls } = watchSetup({ inVoice: true, currentChannel: 'gaming' }, 'general');
  app._watchStream(5, 'gaming');
  assert.deepEqual(calls, [['request', 5], ['watchdog', 5]]);
});

function sidebarSetup(voice, streams) {
  const item = {
    dataset: { code: 'gaming' }, classList: { contains: () => false }, nextElementSibling: null,
    querySelector: () => null,
    appendChild() {},
    after(node) { item.nextElementSibling = node; },
  };
  const watched = [];
  const menus = [];
  const app = setup({
    querySelectorAll: (sel) => (sel === '.channel-item' ? [item] : []),
    createElement: () => {
      const node = { classList: { contains: (name) => node.className === name } };
      const found = {};
      node.querySelectorAll = (sel) => (found[sel] ??= rowsWith(node.innerHTML, sel.slice(1)));
      return node;
    },
  }, {
    voice: { talkingState: new Map(), screenSharers: new Set(), linkDown: new Set(), ...voice },
    voiceCounts: { gaming: 2 },
    voiceChannelUsers: { gaming: [{ id: 5, username: 'alice' }, { id: 6, username: 'bob' }] },
    _streamInfoByChannel: { gaming: streams },
    _watchStream: (...args) => watched.push(args),
    _showVoiceUserMenu: (anchor, ...args) => menus.push(args),
  });
  app._updateChannelVoiceIndicators();
  const html = item.nextElementSibling.innerHTML;
  const row = (name) => html.split('<div class="channel-voice-user').find(r => r.includes(`data-username="${name}"`));
  return { app, item, html, row, watched, menus };
}

test('the sidebar shows LIVE to a member who is not in the call, and the click names the room', () => {
  const { item, row, watched, menus } = sidebarSetup({ inVoice: false, currentChannel: null }, [ALICE_LIVE]);
  assert.match(row('alice'), /class="cvu-live"/);
  assert.doesNotMatch(row('bob'), /cvu-live/, 'only the one sharing');
  const [live] = item.nextElementSibling.querySelectorAll('.cvu-live');
  live.fire('click');
  assert.deepEqual(watched, [[5, 'gaming']]);
  // Its right-click menu, with Watch stream, is about the same room.
  item.nextElementSibling.querySelectorAll('.channel-voice-user')[0].fire('contextmenu');
  assert.deepEqual(menus, [[5, 'alice', 'gaming']]);
});

test('inside the call, LIVE still shows from the share\'s own signal before the list arrives', () => {
  const { row } = sidebarSetup({ inVoice: true, currentChannel: 'gaming', screenSharers: new Set([6]) }, []);
  assert.match(row('bob'), /class="cvu-live"/);
  assert.doesNotMatch(row('alice'), /cvu-live/);
});

test('the voice user menu offers Watch stream from that room\'s list and watches in that room', () => {
  let menu = null;
  const watched = [];
  const handlers = {};
  const app = setup({
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {}, removeEventListener() {},
    body: { appendChild() {} },
    createElement: () => {
      let buttons = null;
      menu = {
        style: {},
        getBoundingClientRect: () => ({}),
        querySelector: () => ({ addEventListener() {} }),
        querySelectorAll: (sel) => (sel !== '.voice-user-menu-action' ? [] : (buttons ??= [...menu.innerHTML.matchAll(/data-action="([^"]+)"/g)].map(([, action]) => {
          const button = { dataset: { action }, addEventListener(type, fn) { button.click = () => fn({ stopPropagation() {} }); } };
          return button;
        }))),
      };
      return menu;
    },
  }, {
    socket: { on: (event, handler) => { handlers[event] = handler; }, emit() {} },
    voice: { inVoice: false, screenSharers: new Set(), isUserDeafened: () => false },
    _hasPerm: () => false,
    _watchStream: (...args) => watched.push(args),
  });
  app._listenFeatureEvents();
  handlers['stream-viewers-update']({ channelCode: 'gaming', streams: [ALICE_LIVE] });
  handlers['stream-viewers-update']({ channelCode: 'chill', streams: [] });
  const anchor = { getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0 }) };

  app._showVoiceUserMenu(anchor, 5, 'alice', 'chill');
  assert.doesNotMatch(menu.innerHTML, /watch-stream/, 'not live in that room');

  app._showVoiceUserMenu(anchor, 5, 'alice', 'gaming');
  assert.match(menu.innerHTML, /data-action="watch-stream"/);
  menu.querySelectorAll('.voice-user-menu-action').find(b => b.dataset.action === 'watch-stream').click();
  assert.deepEqual(watched, [[5, 'gaming']]);
});
