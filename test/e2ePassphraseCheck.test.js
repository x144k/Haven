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
