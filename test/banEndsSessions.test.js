'use strict';

// A ban ends the member's sessions. verifyToken checked the signature, the
// password version and the account, never bans, so a banned member's token
// kept working on every HTTP route that has no ban check of its own. A token
// handed out after the ban (a 2FA code entered just after it) carries the
// new password version, so verification refuses banned accounts as well.
//
//   node --test test/banEndsSessions.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-ban-sessions-'));
process.env.JWT_SECRET = 'ban-ends-sessions-test-secret';
delete process.env.HAVEN_DATABASE_URL;

const jwt = require('jsonwebtoken');
const { initDatabase } = require('../src/database');
const { verifyToken, verifyTokenAsync } = require('../src/auth');
const registerModeration = require('../src/socketHandlers/moderation');

// src/auth.js keeps cleanup timers running, so end the process once done.
test.after(() => setImmediate(() => process.exit(0)));

const addUser = (db, name, admin) => Number(db.prepare("INSERT INTO users (username, password_hash, is_admin) VALUES (?, 'x', ?)").run(name, admin ? 1 : 0).lastInsertRowid);
const pwvOf = (db, id) => db.prepare('SELECT password_version FROM users WHERE id = ?').get(id).password_version;

// The ban-user and unban-user socket events, as an admin sends them.
function moderationAs(db, admin) {
  const handlers = {};
  const socket = { user: { id: admin, username: 'admin', isAdmin: true }, on: (ev, fn) => { handlers[ev] = fn; }, emit() {} };
  registerModeration(socket, {
    io: { sockets: { sockets: new Map() }, to: () => ({ emit() {} }) },
    db,
    state: { channelUsers: new Map(), voiceUsers: new Map() },
    userHasPermission: () => true,
    getUserEffectiveLevel: () => 0,
    emitOnlineUsers() {},
    sendChannelMembers() {},
  });
  return {
    ban(userId) {
      let reply;
      handlers['ban-user']({ userId, reason: 'test' }, (r) => { reply = r; });
      assert.equal(reply?.success, true, JSON.stringify(reply));
    },
    unban(userId) { handlers['unban-user']({ userId }); },
  };
}

test('banning a member stops their existing token from verifying', () => {
  const db = initDatabase();
  const admin = addUser(db, 'admin', true);
  const member = addUser(db, 'member', false);
  const token = jwt.sign({ id: member, username: 'member', pwv: 1 }, process.env.JWT_SECRET);
  assert.equal(verifyToken(token)?.id, member);

  moderationAs(db, admin).ban(member);
  assert.equal(verifyToken(token), null);
});

test('a token handed out after the ban is refused until the ban is lifted', async () => {
  const db = initDatabase();
  const admin = addUser(db, 'admin2', true);
  const member = addUser(db, 'late', false);
  const mod = moderationAs(db, admin);
  mod.ban(member);
  // What /totp/validate signs when the code comes in just after the ban:
  // the account as it is now, new password version included.
  const late = jwt.sign({ id: member, username: 'late', pwv: pwvOf(db, member) }, process.env.JWT_SECRET);
  assert.equal(verifyToken(late), null);
  assert.equal(await verifyTokenAsync(late), null);

  // Once unbanned, signing in works at once rather than after the cache.
  mod.unban(member);
  const next = jwt.sign({ id: member, username: 'late', pwv: pwvOf(db, member) }, process.env.JWT_SECRET);
  assert.equal(verifyToken(next)?.id, member);
  assert.equal((await verifyTokenAsync(next))?.id, member);
});

test('a member banned before the upgrade loses their token once', () => {
  let db = initDatabase();
  // As an older server has it: a ban that left the sessions alone, no marker.
  const id = Number(db.prepare("INSERT INTO users (username, password_hash) VALUES ('old-ban', 'x')").run().lastInsertRowid);
  db.prepare("INSERT INTO bans (user_id, banned_by, reason) VALUES (?, ?, 'old')").run(id, id);
  db.prepare("DELETE FROM server_settings WHERE key = 'ban_sessions_revoked'").run();
  const token = jwt.sign({ id, username: 'old-ban', pwv: 1 }, process.env.JWT_SECRET);

  db = initDatabase();
  const pwv = pwvOf(db, id);
  assert.equal(pwv, 2);
  initDatabase();
  assert.equal(pwvOf(db, id), pwv, 'only once');
  // Lifting the ban does not bring the old token back.
  db.prepare('DELETE FROM bans WHERE user_id = ?').run(id);
  assert.equal(verifyToken(token), null);
  assert.equal(verifyToken(jwt.sign({ id, username: 'old-ban', pwv }, process.env.JWT_SECRET))?.id, id);
});

test('every ban write also ends the sessions', () => {
  const root = path.join(__dirname, '..');
  const files = ['server.js', ...fs.readdirSync(path.join(root, 'src'), { recursive: true })
    .filter(f => f.endsWith('.js')).map(f => path.join('src', f))];
  let writes = 0;
  for (const file of files) {
    const src = fs.readFileSync(path.join(root, file), 'utf8');
    for (let i = src.indexOf('INTO bans ('); i !== -1; i = src.indexOf('INTO bans (', i + 1)) {
      writes++;
      // The revoke follows the insert, before the try block that holds it ends.
      const after = src.slice(i, src.indexOf('} catch', i));
      assert.match(after, /revokeSessions\(/, `${file}: a ban written without ending the sessions`);
    }
  }
  assert.equal(writes, 4, 'the socket, HTTP, bot and automod bans');
});
