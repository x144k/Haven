'use strict';

// A kick through the moderation API or a moderation bot takes the member out
// of the channel the way an in-app removal does: its sub-channels and the
// roles they held there go too, and their app gets a fresh channel list.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-api-kick-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'k'.repeat(64);
delete process.env.HAVEN_DATABASE_URL;
const { Server } = require('socket.io');
const { initDatabase } = require('../src/database');
const { setupSocketHandlers } = require('../src/socketHandlers');

const db = initDatabase();
// The socket layer keeps timers running, so end the process once done.
test.after(() => setImmediate(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true });
  process.exit(0);
}));

test('the socket runtime takes a member out of the channel, its sub-channels and the roles held there', () => {
  const addUser = name => Number(db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'x')").run(name).lastInsertRowid);
  const owner = addUser('owner');
  const target = addUser('target');
  const other = addUser('other');
  const parent = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm) VALUES ('general', 'aaaa1111', ?, 0)").run(owner).lastInsertRowid);
  const sub = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, parent_channel_id) VALUES ('side', 'bbbb2222', ?, 0, ?)").run(owner, parent).lastInsertRowid);
  // A channel elsewhere too, so the channel list does not put someone left
  // with no channels back into the open ones.
  const elsewhere = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm, is_private) VALUES ('elsewhere', 'cccc3333', ?, 0, 1)").run(owner).lastInsertRowid);
  const join = db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)');
  for (const id of [parent, sub, elsewhere]) { join.run(id, target); join.run(id, other); }
  const mod = Number(db.prepare("INSERT INTO roles (name, level, scope) VALUES ('Channel Mod', 50, 'channel')").run().lastInsertRowid);
  for (const id of [parent, sub]) db.prepare('INSERT INTO user_roles (user_id, role_id, channel_id) VALUES (?, ?, ?)').run(target, mod, id);

  const io = new Server();
  const runtime = setupSocketHandlers(io, db, { isIpBanned: () => false });
  // One open app for each member.
  const sent = new Map();
  for (const [sid, id] of [['target-app', target], ['other-app', other]]) {
    sent.set(id, []);
    io.sockets.sockets.set(sid, {
      id: sid, user: { id, isAdmin: false }, currentChannel: 'aaaa1111',
      join() {}, leave() {}, emit: event => sent.get(id).push(event),
    });
  }
  const channel = { id: parent, code: 'aaaa1111', name: 'general' };

  runtime.removeChannelMember(channel, target, { toast: false });
  const left = id => db.prepare('SELECT channel_id FROM channel_members WHERE user_id = ? ORDER BY channel_id').all(id).map(r => r.channel_id);
  assert.deepEqual(left(target), [elsewhere], 'out of the channel and its sub-channel');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ? AND channel_id IS NOT NULL').get(target).n, 0,
    'no Channel Mod role left to act with on a rejoin');
  assert.deepEqual(sent.get(target), ['channels-list'], 'a fresh channel list, and no second notice beside the kick');

  // The in-app removal still tells the member itself.
  runtime.removeChannelMember(channel, other);
  assert.deepEqual(left(other), [elsewhere]);
  assert.deepEqual(sent.get(other), ['channels-list', 'toast']);
});

// server.js opens its port as it loads, so it cannot be required here:
// check that both kick routes hand the removal to the runtime, after the
// kick notice, and no longer delete the membership row themselves.
test('both HTTP kick routes use it, after telling the member', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  for (const route of ["app.post('/api/moderation/kick'", "app.post('/api/webhooks/:token/moderation/kick'"]) {
    const start = src.indexOf(route);
    assert.ok(start >= 0, route);
    const body = src.slice(start, src.indexOf('\n});', start));
    assert.ok(!body.includes('DELETE FROM channel_members'), `${route} leaves the removal to the runtime`);
    const kicked = body.indexOf("s.emit('kicked'");
    const removal = body.indexOf('socketRuntime.removeChannelMember(channel, userId, { toast: false })');
    assert.ok(kicked >= 0 && removal > kicked, `${route} tells the member before removing them`);
  }
});
