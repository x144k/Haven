'use strict';

// Deleting a poll takes its pictures with it, as deleting any message takes
// the files it attached. create-poll keeps each option's picture as an
// /uploads/ path in poll_data, and the message text names none of them. No
// delete read the poll_data of what it removed, so the pictures stayed in
// uploads/. The same owner rules apply: someone else's file, or one another
// poll still shows, stays. Drives the handlers without opening a port.
//
//   node --test test/pollPictureRelease.test.js

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const bcrypt = require('bcryptjs');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-poll-pictures-'));
process.env.HAVEN_DATA_DIR = DATA;
process.env.JWT_SECRET = 'poll-pictures-test-secret';
delete process.env.HAVEN_DATABASE_URL;
// auth.js and oidc.js start sweeps when loaded, and registering the message
// handlers and auto-cleanup starts more. Unref them so the test can finish.
const native = { setInterval: global.setInterval, setTimeout: global.setTimeout };
const timers = [];
const quietTimers = () => {
  const mocks = Object.keys(native).map(name => test.mock.method(global, name, (...args) => {
    const timer = native[name](...args);
    timer.unref();
    timers.push(timer);
    return timer;
  }));
  return { restore: () => mocks.forEach(m => m.mock.restore()) };
};
let db, permissions, registerMessages, registerChannels, scrubUserMessages, storage, UPLOADS_DIR, DELETED_ATTACHMENTS_DIR;
const loading = quietTimers();
try {
  db = require('../src/database').initDatabase();
  permissions = require('../src/socketHandlers/permissions')(db);
  registerMessages = require('../src/socketHandlers/messages');
  registerChannels = require('../src/socketHandlers/channels');
  ({ scrubUserMessages } = require('../src/scrubMessages'));
  storage = require('../src/storage');
  ({ UPLOADS_DIR, DELETED_ATTACHMENTS_DIR } = require('../src/paths'));
  // self-purge-messages loads auth.js when it checks the password.
  require('../src/auth');
} finally { loading.restore(); }
test.after(() => {
  timers.forEach(clearInterval);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const addUser = (name) => db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)')
  .run(name, bcrypt.hashSync('pw', 4)).lastInsertRowid;
function addChannel(code, members) {
  const id = db.prepare('INSERT INTO channels (name, code) VALUES (?, ?)').run('polls-' + code, code).lastInsertRowid;
  for (const user of members) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(id, user);
  return id;
}
// A picture `owner` uploaded for a poll option, as the poll dialog does.
function picture(name, owner) {
  fs.writeFileSync(path.join(UPLOADS_DIR, name), 'x');
  db.prepare("INSERT INTO upload_ownership (rel_path, user_id, bytes, scope) VALUES (?, ?, 1, 'channel')").run(name, owner);
  return '/uploads/' + name;
}
const served = (name) => fs.existsSync(path.join(UPLOADS_DIR, name));
const held = (name) => fs.existsSync(path.join(DELETED_ATTACHMENTS_DIR, name)) && !served(name);

const room = { emit() {}, to: () => room };
const io = { to: () => room, sockets: { adapter: { rooms: new Map() }, sockets: new Map() } };

function connect(userId, code, register = registerMessages, isAdmin = false) {
  const handlers = {}, errors = [];
  const socket = {
    id: 'socket-' + userId, connected: true, currentChannel: code,
    user: { id: userId, username: 'u' + userId, displayName: 'u' + userId, isAdmin },
    on(event, fn) { handlers[event] = fn; },
    emit(event, data) { if (event === 'error-msg') errors.push(data); },
    join() {}, leave() {},
  };
  const ctx = {
    io, db,
    state: { channelUsers: new Map(), voiceUsers: new Map(), slowModeTracker: new Map() },
    ...permissions,
    automod: { newAccountWaitMinutes: () => 0 },
    floodCheck: () => false, touchVoiceActivity: () => {}, enforceAutomod: () => false,
    parseFerryTarget: () => null, ferryRelay: () => {}, ferryRelayReply: () => {},
    sendPushNotifications: () => {}, fireWebhookCallbacks: () => {},
    broadcastChannelLists: () => {}, logAudit: () => {},
  };
  const sweeps = quietTimers();
  try { register(socket, ctx); } finally { sweeps.restore(); }
  return { socket, handlers, errors };
}
// Posts a poll through create-poll and returns its message id.
function createPoll({ handlers, errors }, images) {
  handlers['create-poll']({ question: 'Which?', options: images.map((_, i) => 'Option ' + i), images });
  assert.deepEqual(errors, []);
  return db.prepare('SELECT id FROM messages WHERE poll_data IS NOT NULL ORDER BY id DESC LIMIT 1').get().id;
}

test('deleting a poll moves its pictures to deleted-attachments', async () => {
  const author = addUser('author');
  const other = addUser('other');
  addChannel('aaaa1111', [author, other]);
  const member = connect(author, 'aaaa1111');
  const id = createPoll(member, [
    picture('poll-mine.png', author),
    // Someone else's upload, named in this poll.
    picture('poll-theirs.png', other),
    // Also shown by a poll that stays.
    picture('poll-shared.png', author),
  ]);
  createPoll(member, ['/uploads/poll-shared.png', null]);
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get(id).content, '📊 Poll: Which?');

  await member.handlers['delete-message']({ messageId: id });
  assert.equal(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(id), undefined);
  assert.ok(held('poll-mine.png'));
  assert.ok(served('poll-theirs.png'));
  assert.ok(served('poll-shared.png'));
});

test('deleting selected messages moves the pictures of a poll among them', async () => {
  const author = addUser('selector');
  addChannel('bbbb2222', [author]);
  const member = connect(author, 'bbbb2222');
  const id = createPoll(member, [picture('poll-selected.png', author), null]);
  const reply = await new Promise(resolve => member.handlers['delete-messages']({ code: 'bbbb2222', messageIds: [id] }, resolve));
  assert.equal(reply.deleted, 1, JSON.stringify(reply));
  assert.ok(held('poll-selected.png'));
});

test('deleting all your own messages moves your polls\' pictures', async () => {
  const author = addUser('leaver');
  addChannel('cccc3333', [author]);
  db.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('allow_self_purge', 'true')").run();
  const member = connect(author, 'cccc3333');
  createPoll(member, [picture('poll-purged.png', author), null]);
  const reply = await new Promise(resolve => member.handlers['self-purge-messages']({ password: 'pw' }, resolve));
  assert.equal(reply.deleted, 1, JSON.stringify(reply));
  assert.ok(held('poll-purged.png'));
});

test('scrubbing a member moves their polls\' pictures', async () => {
  const author = addUser('spammer');
  addChannel('dddd4444', [author]);
  createPoll(connect(author, 'dddd4444'), [picture('poll-scrubbed.png', author), null]);
  const r = await scrubUserMessages({ db, io: null }, author);
  assert.equal(r.deleted, 1);
  assert.ok(held('poll-scrubbed.png'));
});

test('deleting a channel moves the pictures of its polls', async () => {
  const author = addUser('poster');
  const doomed = addChannel('eeee5555', [author]);
  createPoll(connect(author, 'eeee5555'), [picture('poll-channel.png', author), null]);
  await connect(0, null, registerChannels, true).handlers['delete-channel']({ code: 'eeee5555' });
  assert.equal(db.prepare('SELECT 1 FROM channels WHERE id = ?').get(doomed), undefined);
  assert.ok(held('poll-channel.png'));
});

test('auto-cleanup moves the pictures of the old polls it deletes', async () => {
  const author = addUser('ancient');
  const old = addChannel('ffff6666', [author]);
  const id = createPoll(connect(author, 'ffff6666'), [picture('poll-old.png', author), null]);
  db.prepare("UPDATE messages SET created_at = datetime('now', '-30 days') WHERE id = ?").run(id);
  const setting = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  setting.run('cleanup_enabled', 'true');
  setting.run('cleanup_max_age_days', '7');
  // Registered as server.js does it, with the same upload path pattern.
  const sweeps = quietTimers();
  try {
    require('../src/routes/maintenance')({
      app: { get() {}, post() {}, delete() {} }, db, late: {},
      UPLOAD_PATH_RE: /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g,
      isSafeUploadRelPath: storage.isSafeUploadRelPath, moveUploadToDeleted: storage.softDelete,
    });
  } finally { sweeps.restore(); }
  await global.runAutoCleanup();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE channel_id = ?').get(old).n, 0);
  assert.ok(held('poll-old.png'));
});

test('a bot\'s delete reads a poll\'s pictures as well as its text', () => {
  // The bot routes live in server.js and need a running server; their
  // cleanup (relocateUnreferencedUploads) already reads poll_data for the
  // messages that stay.
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.match(src, /SELECT id, content, poll_data, channel_id, is_webhook, webhook_id FROM messages/);
  assert.match(src, /collectUploadRelPaths\(\[msg\.content, msg\.poll_data, \.\.\.replies/);
  assert.match(src, /SELECT m\.id, m\.channel_id, m\.content, m\.poll_data\n/);
  assert.match(src, /collectUploadRelPaths\(deletedMessages\.flatMap\(message => \[message\.content, message\.poll_data\]\)\)/);
});
