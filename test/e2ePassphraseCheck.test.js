'use strict';
// A passphrase is checked against the key backup, since the server never sees
// it. Only a failed decrypt means the passphrase is wrong: a backup that does
// not even decode is something else, and must not cost the user attempts.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/e2e.js'), 'utf8');

function loadE2E() {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({
    window, crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob, console, setTimeout, clearTimeout,
  }), { filename: 'e2e.js' });
  return window.HavenE2E;
}

// Answers get-encrypted-key with the given reply, or never.
const server = (reply) => ({
  once: (ev, handler) => { if (ev === 'encrypted-key-result' && reply) setImmediate(() => handler(reply)); },
  emit() {},
});

test('the key backup tells a right passphrase from a wrong one, an empty server and a broken backup', async () => {
  const HavenE2E = loadE2E();
  const e2e = new HavenE2E();
  const right = await HavenE2E.deriveWrappingKey('correct horse');
  e2e._keyPair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const backup = { ...(await e2e._wrap(right)), state: 'present' };

  assert.equal(await e2e.checkWrappingKey(server(backup), right), 'ok');
  assert.equal(await e2e.checkWrappingKey(server(backup), await HavenE2E.deriveWrappingKey('wrong horse')), 'bad-password');
  assert.equal(await e2e.checkWrappingKey(server({ ...backup, encryptedKey: 'not base64!' }), right), 'error');
  assert.equal(await e2e.checkWrappingKey(server({ state: 'empty', hasPublicKey: false }), right), 'no-backup');
});

// A device with no keys of its own (IndexedDB empty) and a server holding a
// backup locked with `right`, counting what goes to the server and each
// 600,000-round unwrap.
async function keylessDevice(HavenE2E, right) {
  const owner = new HavenE2E();
  owner._keyPair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const backup = { ...(await owner._wrap(right)), state: 'present' };
  const counts = { fetches: 0, unwraps: 0, uploads: 0, saved: 0 };
  const e2e = new HavenE2E();
  Object.assign(e2e, {
    _openDB: async () => {},
    _loadLocal: async () => null,
    _saveLocal: async () => { counts.saved++; },
    _cooldownGet: async () => 0,
    _cooldownSet: async () => {},
  });
  const unwrap = e2e._unwrap;
  e2e._unwrap = function (...args) { counts.unwraps++; return unwrap.apply(this, args); };
  const socket = {
    once: (ev, handler) => { if (ev === 'encrypted-key-result') setImmediate(() => handler(backup)); },
    emit(ev) {
      if (ev === 'get-encrypted-key') counts.fetches++;
      if (ev === 'store-encrypted-key') counts.uploads++;
    },
  };
  const ownerX = (await webcrypto.subtle.exportKey('jwk', owner._keyPair.publicKey)).x;
  return { e2e, counts, socket, ownerX };
}

test('an unlock on a device without keys opens the backup in the check, and init() does not open it again', async () => {
  const HavenE2E = loadE2E();
  const right = await HavenE2E.deriveWrappingKey('correct horse');
  const { e2e, counts, socket, ownerX } = await keylessDevice(HavenE2E, right);
  assert.equal(await e2e.checkWrappingKey(socket, right), 'ok');
  assert.equal(await e2e.init(socket, right), true);
  assert.deepEqual(counts, { fetches: 1, unwraps: 1, uploads: 0, saved: 1 });
  assert.equal(e2e.publicKeyJwk.x, ownerX);
  assert.equal(e2e.serverBackupState, 'present');
});

test('after a check, init() with a key that does not open the backup still makes no keys and uploads nothing', async () => {
  const HavenE2E = loadE2E();
  const right = await HavenE2E.deriveWrappingKey('correct horse');
  const { e2e, counts, socket } = await keylessDevice(HavenE2E, right);
  assert.equal(await e2e.checkWrappingKey(socket, right), 'ok');
  assert.equal(await e2e.init(socket, await HavenE2E.deriveWrappingKey('wrong horse')), false);
  assert.equal(e2e.ghostState, true);
  assert.deepEqual(counts, { fetches: 2, unwraps: 2, uploads: 0, saved: 0 });
  // That init() dropped what the check opened: the next one opens the backup itself.
  assert.equal(await e2e.init(socket, right), true);
  assert.deepEqual(counts, { fetches: 3, unwraps: 3, uploads: 0, saved: 1 });
});

test('init() drops what the check opened even when IndexedDB will not open', async () => {
  const HavenE2E = loadE2E();
  const right = await HavenE2E.deriveWrappingKey('correct horse');
  const { e2e, socket } = await keylessDevice(HavenE2E, right);
  assert.equal(await e2e.checkWrappingKey(socket, right), 'ok');
  e2e._openDB = async () => { throw new Error('IndexedDB blocked'); };
  assert.equal(await e2e.init(socket, right), false);
  assert.ok(!e2e._checked, 'the unwrapped private key is still held');
});

test('a key reset drops what the check opened', async () => {
  const HavenE2E = loadE2E();
  const right = await HavenE2E.deriveWrappingKey('correct horse');
  const e2e = new HavenE2E();
  e2e._keyPair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const backup = { ...(await e2e._wrap(right)), state: 'present' };
  // A device that has no keys of its own yet.
  e2e._keyPair = null;
  e2e._openDB = async () => {};
  e2e._saveLocal = async () => {};
  const socket = {
    once: (ev, handler) => {
      if (ev === 'encrypted-key-result') setImmediate(() => handler(backup));
      if (ev === 'encrypted-key-stored') setImmediate(handler);
    },
    emit() {},
  };
  assert.equal(await e2e.checkWrappingKey(socket, right), 'ok');
  assert.ok(e2e._checked);
  assert.equal(await e2e.resetKeys(socket, right), true);
  assert.ok(!e2e._checked, 'the private key the reset replaced is still held');
});

// The check of a key saved for auto-logins runs after init() has loaded
// this device's keys, and no init() follows it to drop what it opened.
test('a check on a device whose keys are loaded holds nothing it opened', async () => {
  const HavenE2E = loadE2E();
  const right = await HavenE2E.deriveWrappingKey('correct horse');
  const e2e = new HavenE2E();
  e2e._keyPair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const backup = { ...(await e2e._wrap(right)), state: 'present' };
  const socket = { once: (ev, handler) => { if (ev === 'encrypted-key-result') setImmediate(() => handler(backup)); }, emit() {} };
  assert.equal(await e2e.checkWrappingKey(socket, right), 'ok');
  assert.ok(!e2e._checked, 'the unwrapped private key is held');
});

test('init() without a key, as at auto-login, still loads the keys on this device', async () => {
  const HavenE2E = loadE2E();
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey', 'deriveBits']);
  const e2e = new HavenE2E();
  Object.assign(e2e, { _openDB: async () => {}, _loadLocal: async () => pair });
  assert.equal(await e2e.init(server(null)), true);
  assert.equal(e2e.ready, true);
});
