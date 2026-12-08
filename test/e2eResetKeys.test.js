'use strict';
// A key reset saved the new keys on this device before uploading their
// backup. When the upload failed or timed out the reset reported a failure,
// but the device had already swapped its old keys for new ones whose public
// key the reset never published, and which the server's backup held only if
// the upload reached it anyway.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/e2e.js'), 'utf8');
const WRAP = 'ab'.repeat(32);

// An IndexedDB whose 'keys' store is a Map, or one that cannot be opened.
function fakeIndexedDB(opens = true) {
  const keys = new Map();
  const store = { put: (v, k) => keys.set(k, v), get: (k) => ({ result: keys.get(k) }), delete: (k) => keys.delete(k) };
  const db = { transaction() { const tx = { objectStore: () => store }; setImmediate(() => tx.oncomplete()); return tx; } };
  return {
    keys,
    open() {
      const req = { result: db, error: new Error('blocked') };
      setImmediate(() => (opens ? req.onsuccess() : req.onerror()));
      return req;
    },
  };
}

function loadE2E(indexedDB) {
  const window = {};
  vm.runInContext(SOURCE, vm.createContext({
    window, indexedDB, crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob, console, setTimeout, clearTimeout,
  }), { filename: 'e2e.js' });
  return window.HavenE2E;
}

async function deviceWithKeys(idb) {
  const e2e = new (loadE2E(idb))();
  await e2e._openDB();
  e2e._keyPair = await e2e._generate();
  await e2e._saveLocal(e2e._keyPair);
  e2e._publicKeyJwk = await webcrypto.subtle.exportKey('jwk', e2e._keyPair.publicKey);
  e2e._ready = true;
  return e2e;
}

// Keeps every backup it is sent and acknowledges only when told to. Like
// Socket.IO, the socket holds what is emitted while it is disconnected and
// sends it on reconnecting.
function server() {
  const acks = [];
  const backups = [];
  const held = [];
  let sent;
  const emitted = new Promise((resolve) => { sent = resolve; });
  const socket = {
    once: (ev, h) => { if (ev === 'encrypted-key-stored') acks.push(h); },
    emit: (ev, data) => {
      if (ev !== 'store-encrypted-key') return;
      (socket.connected === false ? held : backups).push(data);
      sent();
    },
  };
  return {
    backups,
    emitted,
    socket,
    ack: () => acks.splice(0).forEach((h) => h()),
    reconnect: () => { socket.connected = true; backups.push(...held.splice(0)); },
  };
}

test('a reset whose backup upload times out keeps this device on its old keys, even when the ack comes late', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idb = fakeIndexedDB();
  const e2e = await deviceWithKeys(idb);
  const old = e2e._keyPair;
  const oldJwk = e2e._publicKeyJwk;
  const signing = {};
  e2e._signingPair = signing;
  const srv = server();

  const reset = e2e.resetKeys(srv.socket, WRAP);
  await srv.emitted;
  t.mock.timers.tick(5000);
  assert.equal(await reset, false);
  srv.ack();
  await new Promise(setImmediate);

  assert.equal(idb.keys.get('priv'), old.privateKey);
  assert.equal(idb.keys.get('pub'), old.publicKey);
  assert.equal(e2e._keyPair, old);
  assert.equal(e2e._publicKeyJwk, oldJwk);
  assert.equal(e2e._signingPair, signing);
});

test('a reset the server acknowledges moves this device to the keys its new backup holds', async () => {
  const idb = fakeIndexedDB();
  const e2e = await deviceWithKeys(idb);
  const old = e2e._keyPair;
  const srv = server();
  srv.emitted.then(srv.ack);

  assert.equal(await e2e.resetKeys(srv.socket, WRAP), true);
  assert.notEqual(e2e._keyPair, old);
  assert.equal(idb.keys.get('priv'), e2e._keyPair.privateKey);
  const backedUp = await e2e._unwrap(WRAP, srv.backups[0].encryptedKey, srv.backups[0].salt);
  assert.equal(backedUp.x, e2e._publicKeyJwk.x);
});

test('a reset started while disconnected leaves nothing for Socket.IO to send after it gave up', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idb = fakeIndexedDB();
  const e2e = await deviceWithKeys(idb);
  const old = e2e._keyPair;
  const srv = server();
  srv.socket.connected = false;

  const reset = e2e.resetKeys(srv.socket, WRAP);
  await Promise.race([reset, srv.emitted]);
  t.mock.timers.tick(5000);
  assert.equal(await reset, false);
  srv.reconnect();

  assert.equal(srv.backups.length, 0);
  assert.equal(idb.keys.get('priv'), old.privateKey);
  assert.equal(e2e._keyPair, old);
});

test('a reset whose socket drops while the backup is being wrapped sends nothing on reconnecting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idb = fakeIndexedDB();
  const e2e = await deviceWithKeys(idb);
  const old = e2e._keyPair;
  const srv = server();
  const derive = e2e._deriveWrappingKey.bind(e2e);
  e2e._deriveWrappingKey = async (...args) => {
    const key = await derive(...args);
    srv.socket.connected = false;
    return key;
  };

  const reset = e2e.resetKeys(srv.socket, WRAP);
  await Promise.race([reset, srv.emitted]);
  t.mock.timers.tick(5000);
  assert.equal(await reset, false);
  srv.reconnect();

  assert.equal(srv.backups.length, 0);
  assert.equal(idb.keys.get('priv'), old.privateKey);
  assert.equal(e2e._keyPair, old);
});

test('a device that cannot open IndexedDB uploads no backup for keys it could not keep', async () => {
  const e2e = new (loadE2E(fakeIndexedDB(false)))();
  const srv = server();
  assert.equal(await e2e.resetKeys(srv.socket, WRAP), false);
  assert.equal(srv.backups.length, 0);
});
