'use strict';
// A push tap on a cold start can open a DM before this device's encryption
// keys have loaded. Its history came in with nothing to decrypt it and stayed
// that way until something loaded it again, such as switching away and back.
// Now it is loaded again once the keys are ready, in the pop-out too.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const modules = path.join(__dirname, '..', 'public', 'js', 'modules');
const load = async (file) => (await import(pathToFileURL(path.join(modules, file)).href)).default;

const SEALED = JSON.stringify({ v: 2, iv: 'aXZpdml2aXZpdml2', ct: 'c2VhbGVkIGZvciBhbGljZQ==' });
const BOB_KEY = { kty: 'EC', crv: 'P-256', x: 'bbb', y: 'BBB' };
const BOB = { id: 7, username: 'bob' };
const flush = () => new Promise(setImmediate);

// The app with one DM open and its keys still loading: loaded() finishes
// loading them. The server answers a key lookup with bob's key, except
// after loseKeyAnswer(), when the next answer never comes. With pip the
// DM is open in the pop-out, and with main false only there, over #general.
// Keys marked stale, as after a key change on another device, decrypt
// nothing and conflict on publish until synced from the backup.
async function makeApp(dm, { pip = false, main = !pip } = {}) {
  const handlers = {};
  const emitted = [];
  const drawn = [];
  const pipDrawn = [];
  let finish;
  let lost = 0;
  // The pop-out shows its loading placeholder until its history is drawn.
  let pipLoading = pip;
  global.document.querySelector = (sel) => (sel === '#dm-pip-messages .dm-pip-loading' && pipLoading ? {} : null);
  global.HavenE2E = class {
    static isEncrypted(content) { return content === SEALED; }
    get ready() { return !!this._ready; }
    init() { return new Promise((resolve) => { finish = () => { this._ready = true; resolve(true); }; }); }
    publishKey() { return Promise.resolve({ ok: !this.stale, conflict: !!this.stale }); }
    syncFromServer() { this.stale = false; return Promise.resolve({ ok: true, reason: 'synced' }); }
    requestPartnerKey(socket, userId) {
      return new Promise((resolve) => {
        const answer = (data) => { if (data.userId === userId) { socket.off('public-key-result', answer); resolve(data.jwk); } };
        socket.on('public-key-result', answer);
        socket.emit('get-public-key', { userId });
      });
    }
    decrypt(content, userId, jwk) { return Promise.resolve(!this.stale && userId === 7 && jwk === BOB_KEY ? 'hi alice' : null); }
  };
  const socket = {
    on: (ev, fn) => { (handlers[ev] ||= []).push(fn); },
    off: (ev, fn) => { handlers[ev] = handlers[ev].filter((h) => h !== fn); },
    emit: (ev, data) => {
      emitted.push([ev, data]);
      if (ev === 'get-public-key' && lost) { lost--; return; }
      if (ev === 'get-public-key') setImmediate(() => [...handlers['public-key-result']].forEach((h) => h({ userId: data.userId, jwk: BOB_KEY })));
    },
  };
  const base = {
    ...(await load('app-platform.js')),
    ...(await load('app-groups.js')),
    ...(await load('app-socket-channels.js')),
    user: { id: 1 },
    channels: [dm, { code: 'general1', name: 'general' }],
    currentChannel: main ? dm.code : 'general1',
    socket,
    e2e: null,
    _dmPublicKeys: {},
    _pendingKeyReqs: {},
    _e2eNoKey: new Set(),
    _e2eListenersAttached: false,
    _e2eWrappingKey: null,
    _activeDMPip: pip ? dm.code : null,
    _pendingChannelHistoryCode: null,
    _forumLoadingMore: false,
    _historyBefore: null,
    _historyAfter: null,
    _oldestMsgId: null,
    _groupDecrypted: null,
    _pendingE2ENotice: null,
    _appendE2ENotice: () => {},
    _renderMessages: (messages) => drawn.push(messages.map((m) => m.content)),
    _renderDMPiPHistory: (messages) => { pipLoading = false; pipDrawn.push(messages.map((m) => m.content)); },
  };
  const app = new Proxy(base, { get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)) });
  base._listenChannelsAndMessages.call(app);
  const history = () => Promise.all(handlers['message-history'].map((h) => h({ channelCode: dm.code, messages: [{ id: 1, user_id: 7, content: SEALED }] })));
  const sent = (name) => emitted.filter(([ev]) => ev === name).length;
  const fire = (ev) => handlers[ev].forEach((h) => h());
  return { app, history, sent, drawn, pipDrawn, fire, loaded: () => finish(), loseKeyAnswer: () => { lost++; } };
}

let log;
test.beforeEach(() => {
  const store = new Map();
  global.t = (key) => key;
  global.document = { getElementById: () => null };
  global.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  global.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  log = console.log;
  console.log = () => {};
});
test.afterEach(() => {
  for (const name of ['t', 'document', 'window', 'localStorage', 'sessionStorage', 'HavenE2E']) delete global[name];
  console.log = log;
});

test('a 1:1 DM drawn while the keys load is loaded again and decrypted once they have', async () => {
  const { app, history, sent, drawn, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB });
  const starting = app._initE2E();
  await history();
  assert.deepEqual(drawn, [[SEALED]]);
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(drawn, [[SEALED], ['hi alice']]);
});

test('a group DM drawn while the keys load is loaded again once they have, and only once', async () => {
  const { app, history, sent, drawn, loaded } = await makeApp({ code: 'grp00001', is_dm: 1, is_group: 1, dm_target: BOB });
  const starting = app._initE2E();
  await history();
  assert.deepEqual(drawn, [['groups.no_key']]);
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  await flush();
  assert.equal(sent('get-messages'), 1);
});

test('a DM whose history has not come yet when the keys load is not asked for twice', async () => {
  const { app, sent, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB });
  const starting = app._initE2E();
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-public-key'), 0);
  assert.equal(sent('get-messages'), 0);
});

test('a DM drawn while encryption was locked is loaded again once it is unlocked', async () => {
  const { app, history, sent, drawn, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB });
  await history();
  assert.deepEqual(drawn, [[SEALED]]);
  // The password prompt unlocks the same way (_submitE2EPassword).
  app.e2e = new HavenE2E();
  const unlocking = app.e2e.init();
  loaded();
  await unlocking;
  await app._e2eSetupListeners();
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(drawn, [[SEALED], ['hi alice']]);
});

test('setting up the listeners again, as a later unlock does, loads nothing more', async () => {
  const { app, history, sent, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB });
  const starting = app._initE2E();
  await history();
  loaded();
  await starting;
  await flush();
  await history();
  await app._e2eSetupListeners();
  await flush();
  assert.equal(sent('get-public-key'), 1);
  assert.equal(sent('get-messages'), 1);
});

test('a key request lost with the connection does not keep the DM from asking again', async () => {
  const dm = { code: 'dm000001', is_dm: 1, dm_target: BOB };
  const { app, history, sent, drawn, fire, loaded, loseKeyAnswer } = await makeApp(dm);
  // The connection listeners (app-socket.js), for its disconnect handler.
  global.document = { hidden: false, addEventListener() {}, getElementById: (id) => (id.startsWith('status-') ? {} : null) };
  global.window = { addEventListener() {} };
  (await load('app-socket.js'))._listenSession.call(app);
  clearInterval(app._wakeCheckInterval);
  const starting = app._initE2E();
  loaded();
  await starting;
  // The history asks for bob's key, and the connection drops before the
  // answer comes.
  loseKeyAnswer();
  await history();
  assert.equal(sent('get-public-key'), 1);
  fire('disconnect');
  // The reconnect loads the DM again, which asks again and decrypts it.
  await history();
  await flush();
  assert.equal(sent('get-public-key'), 2);
  assert.equal(sent('get-messages'), 1);
  await history();
  const waiting = ['platform.e2e.waiting_for_key'];
  assert.deepEqual(drawn, [waiting, waiting, ['hi alice']]);
});

test('a 1:1 DM drawn in the pop-out while the keys load is loaded again and decrypted once they have', async () => {
  const { app, history, sent, drawn, pipDrawn, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB }, { pip: true });
  const starting = app._initE2E();
  await history();
  assert.deepEqual(pipDrawn, [[SEALED]]);
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[SEALED], ['hi alice']]);
  assert.deepEqual(drawn, []);
});

test('a group DM drawn in the pop-out while the keys load is loaded again once they have, and only once', async () => {
  const { app, history, sent, pipDrawn, loaded } = await makeApp({ code: 'grp00001', is_dm: 1, is_group: 1, dm_target: null }, { pip: true });
  const starting = app._initE2E();
  await history();
  assert.deepEqual(pipDrawn, [['groups.no_key']]);
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  await flush();
  assert.equal(sent('get-messages'), 1);
});

test('a DM drawn in the pop-out while encryption was locked is loaded again once it is unlocked', async () => {
  const { app, history, sent, pipDrawn, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB }, { pip: true });
  await history();
  assert.deepEqual(pipDrawn, [[SEALED]]);
  app.e2e = new HavenE2E();
  const unlocking = app.e2e.init();
  loaded();
  await unlocking;
  await app._e2eSetupListeners();
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[SEALED], ['hi alice']]);
});

test('a DM in the pop-out whose history has not come yet when the keys load is not asked for twice', async () => {
  const { app, sent, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB }, { pip: true });
  const starting = app._initE2E();
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 0);
});

test('a DM open in both the main view and the pop-out is loaded again once, for both', async () => {
  const { app, history, sent, drawn, pipDrawn, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB }, { pip: true, main: true });
  const starting = app._initE2E();
  await history();
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[SEALED], ['hi alice']]);
  assert.deepEqual(drawn, [[SEALED], ['hi alice']]);
});

// Recover Keys from Backup and the key syncs after a key change on another
// device loaded only the main view's DM again, so a DM open in the pop-out
// kept what the old keys could not decrypt.
const UNREADABLE = 'platform.e2e.unable_to_decrypt';

// A 1:1 DM open in the pop-out alone, drawn with keys that are now stale.
async function drawnWithStaleKeys() {
  const made = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB }, { pip: true });
  const starting = made.app._initE2E();
  made.loaded();
  await starting;
  made.app.e2e.stale = true;
  await made.history();
  assert.deepEqual(made.pipDrawn, [[UNREADABLE]]);
  made.app._e2eWrappingKey = 'wrap:correct horse';
  return made;
}

test('Recover Keys from Backup loads a DM open in the pop-out again and decrypts it', async () => {
  const { app, history, sent, drawn, pipDrawn } = await drawnWithStaleKeys();
  await app._recoverE2EFromBackup();
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[UNREADABLE], ['hi alice']]);
  assert.deepEqual(drawn, []);
});

test('the key sync after a key change in another session loads a DM open in the pop-out again', async () => {
  const { history, sent, pipDrawn, fire } = await drawnWithStaleKeys();
  fire('e2e-key-sync');
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[UNREADABLE], ['hi alice']]);
});

test('the key sync queued behind the password prompt loads a DM open in the pop-out again', async () => {
  const { app, history, sent, pipDrawn } = await drawnWithStaleKeys();
  await app._syncE2EFromServer();
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[UNREADABLE], ['hi alice']]);
});

test('unlocking after a key change elsewhere syncs on the conflict and loads a DM open in the pop-out again', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { app, history, sent, pipDrawn } = await drawnWithStaleKeys();
  // The password prompt sets the listeners up again (_submitE2EPassword).
  await app._e2eSetupListeners();
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[UNREADABLE], ['hi alice']]);
});

test('a key conflict synced as the keys first load loads a DM open in the pop-out only once', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const { app, history, sent, pipDrawn, loaded } = await makeApp({ code: 'dm000001', is_dm: 1, dm_target: BOB }, { pip: true });
  app._e2eWrappingKey = 'wrap:correct horse';
  const starting = app._initE2E();
  app.e2e.stale = true;
  await history();
  loaded();
  await starting;
  await flush();
  assert.equal(sent('get-messages'), 1);
  await history();
  assert.deepEqual(pipDrawn, [[SEALED], ['hi alice']]);
});

test('a group DM open in both views is loaded again once after Recover Keys from Backup', async () => {
  const { app, history, sent, loaded } = await makeApp({ code: 'grp00001', is_dm: 1, is_group: 1, dm_target: null }, { pip: true, main: true });
  const starting = app._initE2E();
  loaded();
  await starting;
  await history();
  app._e2eWrappingKey = 'wrap:correct horse';
  await app._recoverE2EFromBackup();
  await flush();
  assert.equal(sent('get-messages'), 1);
});
