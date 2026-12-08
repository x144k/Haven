'use strict';

// The password checks behind a session (2FA setup and removal, new backup
// codes, password change, signing out other sessions, recovery codes, the
// admin's re-check for backups and restores, and the socket's transfer-admin,
// delete-all-my-messages and delete-account) take ten wrong passwords from an
// address, and those count toward the login page's limit. Before, a stolen
// session could keep guessing there. Wrong passwords from other addresses do
// not stop the owner, nor give an address a fresh ten. Runs the router and
// the socket handlers in-process, without a listening port.
//
//   node --test test/sessionPasswordLimits.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-session-pw-limits-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'session-pw-limits-test-secret';
delete process.env.HAVEN_DATABASE_URL;

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const database = require('../src/database');
const db = database.initDatabase();

// Only these process-lifetime cleanup and sweep timers belong to this file:
// the auth import's, and those the socket handlers start when registered.
const intervals = [];
const nativeSetInterval = global.setInterval;
function keepIntervals(fn) {
  const timerMock = test.mock.method(global, 'setInterval', (...args) => {
    const timer = nativeSetInterval(...args);
    intervals.push(timer);
    return timer;
  });
  try { return fn(); } finally { timerMock.mock.restore(); }
}
let router;
const backupRoutes = {};
let socketModules;
keepIntervals(() => {
  ({ router } = require('../src/auth'));
  // The backup routes on a stand-in app; the handler is the last argument.
  const keep = (route, ...handlers) => { backupRoutes[route] = handlers.at(-1); };
  require('../src/routes/backup')({ app: { get: keep, post: keep }, verifyAdminFromDb: () => true, late: {} });
  socketModules = ['roles', 'messages', 'moderation'].map(m => require(`../src/socketHandlers/${m}`));
});
require('../src/httpAudit').setAuditSink(() => {});

test.after(() => {
  for (const timer of intervals) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const PW = 'rightpassword123';
const hash = bcrypt.hashSync(PW, 4);
let accounts = 0;
function account({ totp = false, admin = false, mustChange = false } = {}) {
  const username = `limits${++accounts}`;
  const id = db.prepare('INSERT INTO users (username, password_hash, totp_enabled, is_admin, must_change_password) VALUES (?, ?, ?, ?, ?)')
    .run(username, hash, totp ? 1 : 0, admin ? 1 : 0, mustChange ? 1 : 0).lastInsertRowid;
  return { id, username, token: jwt.sign({ id, username, pwv: 1 }, process.env.JWT_SECRET) };
}

function post(route, body, { token, ip }) {
  return new Promise((resolve, reject) => {
    const req = {
      method: 'POST', url: route, body, ip, socket: {},
      headers: token ? { authorization: `Bearer ${token}` } : {},
      app: { get: () => undefined },
    };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, body: payload }); return this; },
    };
    router.handle(req, res, (err) => reject(err || new Error(`no route for ${route}`)));
  });
}

async function backup(route, { token, ip, body = {}, headers = {} }) {
  let out;
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(payload) { out = { status: this.statusCode, body: payload }; return this; },
  };
  await backupRoutes[route]({ body, ip, headers: { authorization: `Bearer ${token}`, ...headers } }, res);
  return out;
}

// The socket handlers on a stand-in socket from `ip`. Context members the
// password check never reaches are no-ops.
function socketEvents({ id, username }, { ip, admin = false }) {
  const handlers = {};
  const socket = {
    id: `socket-${id}`, user: { id, username, displayName: username, isAdmin: admin, isGuest: false },
    handshake: { address: ip, headers: {} }, on: (event, fn) => { handlers[event] = fn; }, emit() {},
  };
  const known = {
    db, io: { to: () => ({ emit() {} }), emit() {}, sockets: { sockets: new Map() } },
    state: { channelUsers: new Map(), voiceUsers: new Map(), slowModeTracker: new Map() },
    transferAdminRef: { value: false },
  };
  const ctx = new Proxy(known, { get: (t, k) => (k in t ? t[k] : () => {}) });
  keepIntervals(() => { for (const register of socketModules) register(socket, ctx); });
  return (event, data) => new Promise((resolve) => {
    Promise.resolve(handlers[event](data, resolve)).catch(err => resolve({ thrown: err.message }));
  });
}

const routes = [
  ['/totp/verify-setup', {}, (password) => ({ code: '123456', password })],
  ['/totp/disable', { totp: true }, (password) => ({ password })],
  ['/totp/regenerate-backup', { totp: true }, (password) => ({ password })],
  ['/change-password', {}, (password) => ({ currentPassword: password, newPassword: 'brand-new-pass-1' })],
  ['/revoke-sessions', {}, (password) => ({ password })],
  ['/recovery-codes/generate', {}, (password) => ({ password })],
  ['/change-password-required', { mustChange: true }, (password) => ({ oldPassword: password })],
];

routes.forEach(([route, opts, body], i) => {
  test(`${route} stops taking the password after ten wrong ones from an address`, async () => {
    const { token } = account(opts);
    const ip = `203.0.113.${i + 1}`;
    for (let k = 0; k < 10; k++) {
      const r = await post(route, body('wrong-guess'), { token, ip });
      assert.equal(r.status, 401, `guess ${k} is just wrong: ${JSON.stringify(r.body)}`);
    }
    const right = await post(route, body(PW), { token, ip });
    assert.equal(right.status, 429, `refused even with the right password: ${JSON.stringify(right.body)}`);
    assert.match(right.body.error, /Too many wrong passwords/);
  });
});

test('wrong passwords behind a session count toward the login limit', async () => {
  const { username, token } = account();
  const ip = '203.0.113.50';
  for (let k = 0; k < 10; k++) {
    await post('/change-password', { currentPassword: 'wrong-guess', newPassword: 'brand-new-pass-1' }, { token, ip });
  }
  const login = await post('/login', { username, password: PW, eulaVersion: '2.0', ageVerified: true }, { ip });
  assert.equal(login.status, 429, JSON.stringify(login.body));
  assert.match(login.body.error, /Too many wrong passwords/);
});

test('the admin re-check for backups and restores counts wrong passwords per address', async () => {
  const { token } = account();
  const ip = '198.51.100.9';
  for (let k = 0; k < 10; k++) {
    const r = await backup('/api/admin/download-ticket', { token, ip, body: { password: 'wrong-guess' } });
    assert.equal(r.body.error, 'Incorrect password');
  }
  // A restore from the same address is held to the download's ten wrong ones...
  const restore = await backup('/api/admin/restore', { token, ip, headers: { 'x-haven-password': 'wrong-guess' } });
  assert.match(restore.body.error, /Too many wrong passwords/);
  // ...and another address is not.
  const other = await backup('/api/admin/download-ticket', { token, ip: '198.51.100.10', body: { password: PW } });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.ok(other.body.ticket);
});

const socketChecks = [
  ['transfer-admin', { admin: true }, (password) => ({ password })],
  ['self-purge-messages', {}, (password) => ({ password })],
  ['self-delete-account', {}, (password) => ({ password })],
];

socketChecks.forEach(([event, opts, data], i) => {
  test(`the socket's ${event} stops taking the password after ten wrong ones from an address`, async () => {
    db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('allow_self_purge', 'true')").run();
    const emit = socketEvents(account(opts), { ip: `192.0.2.${i + 1}`, ...opts });
    for (let k = 0; k < 10; k++) {
      const r = await emit(event, data('wrong-guess'));
      assert.equal(r.error, 'Incorrect password', `guess ${k} is just wrong: ${JSON.stringify(r)}`);
    }
    const right = await emit(event, data(PW));
    assert.match(right.error || '', /Too many wrong passwords/, `refused even with the right password: ${JSON.stringify(right)}`);
  });
});

test('an address stays held after 21 addresses each give ten wrong passwords', async () => {
  // The account's wrong passwords were cut to the last 200, so the first
  // address's ten dropped out and it could guess again in the same window.
  const addresses = (prefix) => Array.from({ length: 21 }, (_, i) => `${prefix}.${i + 1}`);
  const { token } = account();
  for (const ip of addresses('198.18.0')) {
    for (let k = 0; k < 10; k++) {
      const r = await post('/change-password', { currentPassword: 'wrong-guess', newPassword: 'brand-new-pass-1' }, { token, ip });
      assert.equal(r.status, 401, `${ip} guess ${k} is just wrong: ${JSON.stringify(r.body)}`);
    }
  }
  const right = await post('/change-password', { currentPassword: PW, newPassword: 'brand-new-pass-1' }, { token, ip: '198.18.0.1' });
  assert.equal(right.status, 429, `refused even with the right password: ${JSON.stringify(right.body)}`);

  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('allow_self_purge', 'true')").run();
  const user = account();
  const emits = addresses('198.18.1').map(ip => socketEvents(user, { ip }));
  for (const emit of emits) {
    for (let k = 0; k < 10; k++) {
      const r = await emit('self-purge-messages', { password: 'wrong-guess' });
      assert.equal(r.error, 'Incorrect password', `guess ${k} is just wrong: ${JSON.stringify(r)}`);
    }
  }
  const rightOnSocket = await emits[0]('self-purge-messages', { password: PW });
  assert.match(rightOnSocket.error || '', /Too many wrong passwords/, `refused even with the right password: ${JSON.stringify(rightOnSocket)}`);
});

test('wrong passwords from other addresses do not stop the owner behind a session', async () => {
  // Someone who knows only the username guesses at the login page from two
  // addresses, and the owner's address is not among the five user_ips keeps.
  const { username, token } = account();
  for (const ip of ['198.51.100.61', '198.51.100.62']) {
    for (let k = 0; k < 10; k++) {
      const r = await post('/login', { username, password: 'wrong-guess', eulaVersion: '2.0', ageVerified: true }, { ip });
      assert.equal(r.status, 401, JSON.stringify(r.body));
    }
  }
  const owner = '198.51.100.60';
  const revoke = await post('/revoke-sessions', { password: PW }, { token, ip: owner });
  assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
  const check = await post('/verify-password', { password: PW }, { token: revoke.body.token, ip: owner });
  assert.equal(check.status, 200, JSON.stringify(check.body));
});

// Twenty wrong passwords sent at once from one address. Each check read the
// count before bcrypt ran and noted a wrong password after it, so all twenty
// passed the count before the first was noted.
const bursts = [
  ['/change-password', (user, ip) => (password) => post('/change-password', { currentPassword: password, newPassword: 'brand-new-pass-1' }, { token: user.token, ip })],
  ['/login', (user, ip) => (password) => post('/login', { username: user.username, password, eulaVersion: '2.0', ageVerified: true }, { ip })],
  ['self-purge-messages', (user, ip) => {
    const emit = socketEvents(user, { ip });
    return (password) => emit('self-purge-messages', { password });
  }],
];

bursts.forEach(([check, sender], i) => {
  test(`${check} lets ten of twenty wrong passwords sent together reach bcrypt`, async (t) => {
    db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('allow_self_purge', 'true')").run();
    const send = sender(account(), `203.0.113.${70 + i}`);
    const compare = t.mock.method(require('../src/bcryptWorkers'), 'compare');
    const replies = await Promise.all(Array.from({ length: 20 }, () => send('wrong-guess')));
    assert.equal(compare.mock.callCount(), 10);
    const held = replies.filter(r => /Too many wrong passwords/.test((r.body || r).error || ''));
    assert.equal(held.length, 10, JSON.stringify(replies));
  });
});

test('a password check that passes or throws does not count toward the ten', async (t) => {
  const { token } = account();
  for (let k = 0; k < 11; k++) {
    const r = await post('/verify-password', { password: PW }, { token, ip: '203.0.113.81' });
    assert.equal(r.status, 200, `right password ${k}: ${JSON.stringify(r.body)}`);
  }
  t.mock.method(console, 'error', () => {});
  const compare = t.mock.method(require('../src/bcryptWorkers'), 'compare', async () => { throw new Error('The bcrypt worker stopped'); });
  for (let k = 0; k < 10; k++) {
    const r = await post('/verify-password', { password: 'wrong-guess' }, { token, ip: '203.0.113.82' });
    assert.equal(r.status, 500, JSON.stringify(r.body));
  }
  compare.mock.restore();
  const right = await post('/verify-password', { password: PW }, { token, ip: '203.0.113.82' });
  assert.equal(right.status, 200, JSON.stringify(right.body));
});
