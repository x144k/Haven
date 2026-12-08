'use strict';

// A replaced signing key is kept so that messages signed before a key reset
// still verify, and force: true lets an account publish a new key as often as
// it likes. get-signing-key only ever serves the newest 50, so keeping more
// only grew the table, one row per new key.
//
//   node --test test/signingKeyHistoryCap.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');
const { migrateGroupDmTrust } = require('../src/groupDmSchema');
const registerGroups = require('../src/socketHandlers/groupE2E');

// The real handlers on a stand-in socket: what they register, what they send.
function connect(db, userId) {
  const handlers = new Map();
  const sent = [];
  const socket = {
    user: { id: userId },
    on: (event, handler) => handlers.set(event, handler),
    emit: (event, data) => sent.push({ event, data }),
  };
  registerGroups(socket, { io: { to: () => ({ emit() {} }) }, db, state: {} });
  return { handlers, sent };
}

const jwk = (x) => ({ kty: 'EC', crv: 'P-256', x, y: `y${x}` });

test('only the newest 50 signing keys are kept, the ones get-signing-key serves', async () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, signing_key TEXT, signing_backup TEXT)');
  migrateGroupDmTrust(db);
  db.prepare('INSERT INTO users (id) VALUES (1), (2)').run();
  const gina = connect(db, 1);
  const hal = connect(db, 2);

  hal.handlers.get('publish-signing-key')({ jwk: jwk('h1') });
  for (let i = 1; i <= 60; i++) gina.handlers.get('publish-signing-key')({ jwk: jwk(`g${i}`), force: true });
  assert.equal(gina.sent.filter((s) => s.event === 'signing-key-published').length, 60, 'every publish is accepted');

  const kept = (userId) => db.prepare('SELECT jwk FROM user_signing_keys WHERE user_id = ? ORDER BY rowid DESC')
    .all(userId).map((r) => JSON.parse(r.jwk).x);
  const newest50 = Array.from({ length: 50 }, (_, i) => `g${60 - i}`);
  assert.deepEqual(kept(1), newest50, 'the 10 oldest keys are dropped');
  assert.deepEqual(kept(2), ['h1'], "another account's keys are untouched");

  await hal.handlers.get('get-signing-key')({ userId: 1 });
  const { data } = hal.sent.find((s) => s.event === 'signing-key-result');
  assert.equal(data.jwk.x, 'g60', 'the current key is the newest');
  assert.deepEqual(data.keys.map((k) => k.x), newest50, 'the same 50 keys are still served, newest first');
  db.close();
});
