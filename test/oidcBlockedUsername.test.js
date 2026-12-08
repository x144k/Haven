'use strict';

/**
 * An account created through SSO gets a username without a word the admin
 * has blocked, the same rule /register applies. A provider name with one in
 * it is skipped for the next claim, and for the subject when none is left.
 * A blocked subject gives a random sso_ name, and a numbered name that
 * reads as a blocked word is skipped for the next number.
 *
 *   node --test test/oidcBlockedUsername.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-oidc-blocked-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'oidc-blocked-test-secret';
process.env.PUBLIC_URL = 'https://haven.test';
delete process.env.HAVEN_DATABASE_URL;

const database = require('../src/database');
const db = database.initDatabase();
db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('blocked_name_words', ?)").run('badword\nnope');

// Stand in for the provider: every callback signs in with `claims`.
const oidc = require('../src/oidc');
let claims;
oidc.isOidcEnabled = () => true;
oidc.takeTransaction = () => ({ nonce: 'nonce', verifier: 'verifier', bind: 'bind' });
oidc.exchangeCode = async () => ({ id_token: 'id-token' });
oidc.verifyIdToken = async () => claims;
oidc.getOidcConfig = () => ({ enabled: true, issuerKey: 'https://id.example.com', createUsers: true });

// Only the process-lifetime auth cleanup timers belong to this import.
const intervals = [];
const nativeSetInterval = global.setInterval;
const timerMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  intervals.push(timer);
  return timer;
});
let router;
try { ({ router } = require('../src/auth')); }
finally { timerMock.mock.restore(); }
const callback = router.stack.find(l => l.route && l.route.path === '/oidc/callback').route.stack.at(-1).handle;

test.after(() => {
  for (const timer of intervals) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function signIn(withClaims) {
  claims = withClaims;
  const res = { set() {}, redirect(url) { this.location = url; }, send(body) { this.body = body; } };
  await callback({
    query: { state: 'state', code: 'code' },
    headers: { cookie: 'haven_oidc_bind=bind' },
    app: { get: () => null },
  }, res);
  assert.equal(res.location, undefined, 'the sign-in finished');
  return db.prepare('SELECT username FROM users WHERE oidc_subject = ?').get(withClaims.sub)?.username;
}

test('a provider username with a blocked word is not used for a new account', async () => {
  assert.equal(await signIn({ sub: 'subject-one', preferred_username: 'friendly' }), 'friendly');
  assert.equal(await signIn({ sub: 'subject-two', preferred_username: 'xXb4dw0rdXx', email: 'jsmith@example.com' }), 'jsmith');
  assert.equal(await signIn({ sub: 'subject-three', preferred_username: 'badword_fan', name: 'Bad Word' }), 'sso_subjectthree');
  assert.match(await signIn({ sub: 'badword-fan', preferred_username: 'badword', email: 'badword@example.com' }), /^sso_[0-9a-f]{12}$/);
});

test('a numbered name that reads as a blocked word is skipped', async () => {
  assert.equal(await signIn({ sub: 'nop-one', preferred_username: 'nop' }), 'nop');
  assert.equal(await signIn({ sub: 'nop-two', preferred_username: 'nop' }), 'nop2');
  // "nop3" reads as "nope".
  assert.equal(await signIn({ sub: 'nop-three', preferred_username: 'nop' }), 'nop4');
});
