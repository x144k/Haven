'use strict';
// Slash commands that rewrite a DM's text (/shrug, /me, /roll...) run in the
// client so they survive encryption (#5297). The main box and the DM pop-out
// read them from one table, so a command added there works in both.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const load = async (name) => (await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules', name)).href)).default;

async function setup(overrides = {}) {
  const messages = await load('app-messages.js');
  const pip = await load('app-pip-panels.js');
  const inputs = {
    'message-input': { value: '', style: {}, focus() {}, dispatchEvent() {} },
    'dm-pip-input': { value: '', style: {}, focus() {}, dispatchEvent() {} },
  };
  global.t = (key) => key;
  global.document = { getElementById: (id) => inputs[id] || null, querySelector: () => null };
  const emitted = [];
  const state = {
    ...messages,
    ...pip,
    user: { username: 'ann', displayName: 'Ann' },
    channels: [{ code: 'dm1', is_dm: 1, dm_target: { id: 2 } }],
    currentChannel: 'dm1',
    _activeDMPip: 'dm1',
    socket: { connected: true, emit: (ev, data) => emitted.push([ev, data]) },
    notifications: { play() {} },
    replyingTo: null,
    stickers: [],
    _imageQueue: [],
    _fileQueue: [],
    _pipImageQueue: [],
    _dmPipReplyingTo: null,
    _pendingQuote: null,
    _dmPipPendingQuote: null,
    _selfDestructArmed: false,
    _silentArmed: false,
    _highlightArmed: false,
    _burnArmed: false,
    _silentSplit: (content) => ({ content, silent: false }),
    _autoEmoteWords: (text) => text,
    _dmSendGate: async () => ({ partner: null }),
    ...overrides,
  };
  const app = new Proxy(state, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  const sent = async (box, text) => {
    emitted.length = 0;
    inputs[box].value = text;
    if (box === 'message-input') await app._sendMessage();
    else app._sendDMPiPMessage();
    await new Promise(r => setTimeout(r, 20));
    return emitted.filter(([ev]) => ev === 'send-message').map(([, d]) => d.content);
  };
  return { app, sent };
}

test('a DM slash command becomes its text, and anything else is left alone', async () => {
  const { app } = await setup();
  assert.equal(app._clientSlashText('/shrug hi'), 'hi ¯\\_(ツ)_/¯');
  assert.equal(app._clientSlashText('  /me waves  '), '_Ann waves_');
  assert.equal(app._clientSlashText('/spoiler'), null, 'nothing to hide');
  assert.equal(app._clientSlashText('/nosuch thing'), null);
  assert.equal(app._clientSlashText('hello'), null);
});

test('the main box and the DM pop-out send the same text for a slash command', async () => {
  const { sent } = await setup();
  assert.deepEqual(await sent('message-input', '/shrug hi'), ['hi ¯\\_(ツ)_/¯']);
  assert.deepEqual(await sent('dm-pip-input', '/shrug hi'), ['hi ¯\\_(ツ)_/¯']);
});

test('a command named like a built-in object property is sent as typed', async () => {
  const { app, sent } = await setup();
  assert.equal(app._clientSlashText('/constructor'), null);
  assert.equal(app._clientSlashText('/Constructor hi'), null);
  assert.deepEqual(await sent('message-input', '/constructor'), ['/constructor']);
  assert.deepEqual(await sent('dm-pip-input', '/constructor'), ['/constructor']);
});

test('a command added to the shared table works in both boxes', async () => {
  const { sent } = await setup({ _clientSlashText: (content) => (content === '/wink' ? ';)' : null) });
  assert.deepEqual(await sent('message-input', '/wink'), [';)']);
  assert.deepEqual(await sent('dm-pip-input', '/wink'), [';)']);
});
