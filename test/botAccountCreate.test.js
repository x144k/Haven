'use strict';

// A new bot gets the roles every new member gets. When those carry more
// than its maker holds, the maker could not manage the bot
// (src/botAccounts.js), so it is not made and no token is handed out.
// A check that fails is not mistaken for that refusal.
//
//   node --test test/botAccountCreate.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-bot-create-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'bot-create-test-secret';
delete process.env.HAVEN_DATABASE_URL;

const database = require('../src/database');
const createPermissions = require('../src/socketHandlers/permissions');
const bots = require('../src/botAccounts');
const db = database.initDatabase();

// The handlers load src/auth, whose cleanup timers would keep this
// process alive; only those are cleared afterwards.
const intervals = [];
const nativeSetInterval = global.setInterval;
const intervalMock = test.mock.method(global, 'setInterval', (...args) => {
  const timer = nativeSetInterval(...args);
  intervals.push(timer);
  return timer;
});
let registerBotAccounts;
try { registerBotAccounts = require('../src/socketHandlers/botAccounts'); }
finally { intervalMock.mock.restore(); }

test.after(() => {
  for (const timer of intervals) clearInterval(timer);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// The Bots page handlers for one signed in account, without a server.
function asker(user) {
  const handlers = {};
  const socket = { user, on: (event, fn) => { handlers[event] = fn; } };
  const io = { sockets: { sockets: new Map() }, except: () => ({ emit() {} }) };
  registerBotAccounts(socket, {
    io, db, userHasPermission: createPermissions(db).userHasPermission,
    state: { channelUsers: new Map(), voiceUsers: new Map() },
  });
  return (event, data) => new Promise((resolve) => handlers[event](data, resolve));
}

test('a Bot Manager without the automatic role cannot make a bot that would get it', async () => {
  // Given Manage Bots, but made before the automatic role was: they do not
  // hold what it carries.
  const keeperRole = db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Bot Keeper', 10, 'server')").run().lastInsertRowid;
  db.prepare("INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, 'manage_bots', 1)").run(keeperRole);
  const keeper = db.prepare("INSERT INTO users (username, password_hash) VALUES ('keeper', 'x')").run().lastInsertRowid;
  db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(keeper, keeperRole);
  const ask = asker({ id: keeper, username: 'keeper', isAdmin: false });

  const refused = await ask('create-bot', { name: 'logbot' });
  assert.match(refused.error || '', /only the admin can make a bot/);
  assert.equal(refused.token, undefined);
  assert.equal(db.prepare("SELECT 1 FROM users WHERE username = 'logbot'").get(), undefined, 'nothing is left behind');

  // Holding the automatic role too, they can.
  const auto = db.prepare("SELECT id FROM roles WHERE auto_assign = 1 AND scope = 'server'").get();
  db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, NULL)').run(keeper, auto.id);
  const made = await ask('create-bot', { name: 'logbot' });
  assert.ok(made.token, JSON.stringify(made));
  assert.equal(made.bot.name, 'logbot');
});

test('a check that fails is logged and reported as a failure, not a refusal', async (t) => {
  const boss = db.prepare("INSERT INTO users (username, password_hash) VALUES ('boss', 'x')").run().lastInsertRowid;
  const ask = asker({ id: boss, username: 'boss', isAdmin: true });
  t.mock.method(bots, 'access', () => { throw new Error('database is locked'); });
  const logged = t.mock.method(console, 'error', () => {});

  const failed = await ask('create-bot', { name: 'lockbot' });
  assert.equal(failed.error, 'Could not make the bot');
  assert.equal(logged.mock.callCount(), 1);
  assert.equal(db.prepare("SELECT 1 FROM users WHERE username = 'lockbot'").get(), undefined, 'nothing is left behind');
});
