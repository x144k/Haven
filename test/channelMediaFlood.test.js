'use strict';

// The Files & Media gallery reads every top-level message in a channel to find
// its links and uploads: the LIKE filters cannot use an index, so LIMIT 5000
// caps the reply, not the work. It gets a rate limit of its own like search,
// on top of the general 60-per-10-seconds budget.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-media-flood-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase } = require('../src/database');
const db = initDatabase();
const permissions = require('../src/socketHandlers/permissions')(db);
const registerMessages = require('../src/socketHandlers/messages');

const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'src/socketHandlers/index.js'), 'utf8');

test.after(() => {
  clearInterval(global.__havenBurnSweep);
  clearInterval(global.__havenScheduleSweep);
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// The limit the server applies to a bucket, read from FLOOD_LIMITS.
function floodLimit(bucket) {
  const m = indexSrc.match(new RegExp(`\\n\\s+${bucket}:\\s*\\{\\s*max: (\\d+), windowMs: (\\d+) \\}`));
  assert.ok(m, `FLOOD_LIMITS has a ${bucket} bucket`);
  return { max: Number(m[1]), windowMs: Number(m[2]) };
}

test('the eleventh gallery request within ten seconds is refused', () => {
  const uid = Number(db.prepare("INSERT INTO users (username, password_hash) VALUES ('gallery', 'x')").run().lastInsertRowid);
  const ch = Number(db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('pics', 'abcd1234', ?)").run(uid).lastInsertRowid);
  db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(ch, uid);
  db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, ?, ?)').run(ch, uid, 'see https://example.com/a');

  const handlers = new Map();
  const emitted = [];
  const socket = {
    id: 'media-flood', user: { id: uid, username: 'gallery', displayName: 'gallery', isAdmin: false },
    on(event, fn) { handlers.set(event, fn); },
    emit(event, data) { emitted.push([event, data]); },
    join() {}, leave() {},
  };
  // Counts each bucket against the max floodCheck uses; all eleven calls fall
  // inside one window.
  const hits = new Map();
  const floodCheck = (bucket) => {
    const { max } = floodLimit(bucket);
    const n = hits.get(bucket) || 0;
    if (n >= max) return true;
    hits.set(bucket, n + 1);
    return false;
  };
  registerMessages(socket, {
    io: { to: () => ({ emit() {} }), in: () => ({ emit() {} }) }, db,
    state: { channelUsers: new Map(), voiceUsers: new Map(), slowModeTracker: new Map() },
    ...permissions, floodCheck,
  });

  const get = handlers.get('get-channel-media');
  emitted.length = 0;
  for (let i = 0; i < 11; i++) get({ code: 'abcd1234' });
  const answers = emitted.filter(([e]) => e === 'channel-media');
  assert.equal(answers.length, 10, 'ten requests are answered');
  assert.equal(answers[0][1].links.length, 1);
  assert.deepEqual(emitted.at(-1), ['error-msg', 'Slow down a moment'], 'the eleventh is refused');
  assert.equal(hits.size, 1, 'one bucket');
  const [bucket] = hits.keys();
  assert.equal(bucket, 'mediaGallery', 'its own bucket, not the general or the search one');
  assert.deepEqual(floodLimit(bucket), { max: 10, windowMs: 10000 });
});
