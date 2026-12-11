'use strict';

// The resident bot's API key (src/residentBot/apiKey.js): the server takes
// it out of its environment so child processes never inherit it, and on
// macOS reads it from the Keychain only when a bot profile is set up.
//
//   node --test test/residentBotApiKey.test.js

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

function fresh() {
  delete require.cache[require.resolve('../src/residentBot/apiKey')];
  return require('../src/residentBot/apiKey');
}

// A data folder, with a bot profile in it or not.
function dataDir(withProfile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-botkey-'));
  if (withProfile) {
    fs.mkdirSync(path.join(dir, 'resident-bot'));
    fs.writeFileSync(path.join(dir, 'resident-bot', 'profile.json'), '{}');
  }
  return dir;
}

test('the key moves out of the environment into the module', () => {
  const K = fresh();
  const env = { ANTHROPIC_API_KEY: '  key-for-tests-1234\n', OTHER: 'kept' };
  assert.equal(K.hasApiKey(), false);
  assert.equal(K.takeApiKey({ env, platform: 'linux' }), true);
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.equal(env.OTHER, 'kept');
  assert.equal(K.apiKey(), 'key-for-tests-1234');
  assert.equal(K.hasApiKey(), true);
  // A second call with nothing set keeps the key it already holds.
  assert.equal(K.takeApiKey({ env: {}, platform: 'linux' }), true);
  assert.equal(K.apiKey(), 'key-for-tests-1234');
});

test('a missing or blank key is no key, and a blank variable is still removed', () => {
  const K = fresh();
  assert.equal(K.takeApiKey({ env: {}, platform: 'linux' }), false);
  const env = { ANTHROPIC_API_KEY: '   ' };
  assert.equal(K.takeApiKey({ env, platform: 'linux' }), false);
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.equal(K.apiKey(), null);
});

test('on macOS the Keychain is asked only when a bot profile is set up and no key is set', () => {
  const withProfile = dataDir(true);
  const without = dataDir(false);
  try {
    let asked = 0;
    const keychain = () => { asked++; return 'key-from-keychain-5678'; };
    let K = fresh();
    assert.equal(K.takeApiKey({ env: {}, dataDir: without, platform: 'darwin', keychain }), false);
    assert.equal(K.takeApiKey({ env: {}, platform: 'darwin', keychain }), false, 'no data folder given');
    assert.equal(K.takeApiKey({ env: {}, dataDir: withProfile, platform: 'linux', keychain }), false);
    assert.equal(asked, 0);
    assert.equal(K.takeApiKey({ env: {}, dataDir: withProfile, platform: 'darwin', keychain }), true);
    assert.equal(K.apiKey(), 'key-from-keychain-5678');
    assert.equal(asked, 1);
    // A key in the environment wins, and the Keychain is not asked.
    K = fresh();
    assert.equal(K.takeApiKey({ env: { ANTHROPIC_API_KEY: 'key-from-env-9999' }, dataDir: withProfile, platform: 'darwin', keychain }), true);
    assert.equal(K.apiKey(), 'key-from-env-9999');
    assert.equal(asked, 1);
    // No Keychain item, or a locked Keychain: no key.
    K = fresh();
    assert.equal(K.takeApiKey({ env: {}, dataDir: withProfile, platform: 'darwin', keychain: () => null }), false);
  } finally {
    fs.rmSync(withProfile, { recursive: true, force: true });
    fs.rmSync(without, { recursive: true, force: true });
  }
});

test('server.js takes the key right after the .env files load, with its data folder', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const take = src.indexOf("require('./src/residentBot/apiKey').takeApiKey({ dataDir: DATA_DIR })");
  assert.ok(take > 0);
  assert.ok(take > src.lastIndexOf("require('dotenv').config"), 'after both .env files');
  assert.ok(take < src.indexOf("require('./src/outboundProxy').install()"), 'before the rest of startup');
});
