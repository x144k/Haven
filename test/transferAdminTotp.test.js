'use strict';

// An SSO-only admin confirms transfer-admin with their authenticator code.
// That check shares the per-account code rules with the backup and restore
// re-auth: a code works once, and ten wrong codes hold the account back.
//
//   node --test test/transferAdminTotp.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const OTPAuth = require('otpauth');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-transfer-totp-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'transfer-totp-test-secret';

// auth.js starts its cleanup intervals on load; clear them so the run ends.
const intervals = [];
const nativeSetInterval = global.setInterval;
const timerMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  intervals.push(timer);
  return timer;
});
try { require('../src/auth'); }
finally { timerMock.mock.restore(); }
const { checkAdminReauth } = require('../src/adminReauth');
const registerRoles = require('../src/socketHandlers/roles');

test.after(() => {
  for (const timer of intervals) clearInterval(timer);
  fs.rmSync(DATA, { recursive: true, force: true });
});

const SECRET = new OTPAuth.Secret().base32;
const totp = new OTPAuth.TOTP({
  issuer: 'Haven', label: 'boss', algorithm: 'SHA1', digits: 6, period: 30,
  secret: OTPAuth.Secret.fromBase32(SECRET)
});

const db = new Database(':memory:');
db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT,
  oidc_subject TEXT, totp_secret TEXT, totp_enabled INTEGER, is_admin INTEGER, is_bot INTEGER DEFAULT 0)`);
for (const id of [501, 502]) {
  db.prepare("INSERT INTO users VALUES (?, 'boss', '', 'sso-subject', ?, 1, 1, 0)").run(id, SECRET);
}

function transferAdmin(adminId, data) {
  const handlers = {};
  const socket = { user: { id: adminId, isAdmin: true }, on: (ev, fn) => { handlers[ev] = fn; } };
  registerRoles(socket, { db, state: { channelUsers: new Map() }, transferAdminRef: { value: false } });
  return new Promise((resolve) => handlers['transfer-admin'](data, resolve));
}

test('a code already used for a backup re-auth does not confirm a transfer', async () => {
  const code = totp.generate();
  assert.equal(await checkAdminReauth(db, 501, { code }), null, 'the re-auth takes the code');
  const res = await transferAdmin(501, { totpCode: code, userId: 2 });
  assert.equal(res.error, 'Incorrect code');
});

test('wrong codes at the backup re-auth also hold back the transfer', async () => {
  const valid = [-30, 0, 30].map(s => totp.generate({ timestamp: Date.now() + s * 1000 }));
  const wrong = ['000000', '111111', '222222', '333333'].find(c => !valid.includes(c));
  for (let i = 0; i < 10; i++) {
    assert.equal(await checkAdminReauth(db, 502, { code: wrong }), 'Incorrect two-factor code');
  }
  const res = await transferAdmin(502, { totpCode: totp.generate(), userId: 2 });
  assert.equal(res.error, 'Too many wrong codes. Wait a few minutes and try again.');
});
