'use strict';

// The search index holds message content only, so only a content edit should
// re-index a message. The update trigger used to fire on every UPDATE of a
// message (protect, NSFW, titles, moves, unlinking a member's messages), and
// databases made before the fix keep that trigger until boot swaps it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-fts-trigger-'));
process.env.HAVEN_DATA_DIR = DATA;
delete process.env.HAVEN_SEARCH_TOKENIZER;
const { initDatabase } = require('../src/database');
const { ensureSearchIndex } = require('../src/searchIndex');
const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const triggerSql = () => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_au'").get().sql;
// Every write to the index lands in its _data shadow table.
const indexData = () => db.prepare('SELECT id, block FROM messages_fts_data ORDER BY id').all();
const matches = (word) => db.prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').all(word).map(r => r.rowid);

db.prepare("INSERT INTO users (id, username, password_hash) VALUES (801, 'ftstester', 'x')").run();
const channelId = Number(db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('fts', 'fts00001', 801)").run().lastInsertRowid);
const post = (content) => Number(db.prepare('INSERT INTO messages (channel_id, user_id, content) VALUES (?, 801, ?)').run(channelId, content).lastInsertRowid);

function assertOnlyContentReindexes(id, before, after) {
  const data = indexData();
  db.prepare('UPDATE messages SET is_archived = 1 WHERE id = ?').run(id);
  db.prepare("UPDATE messages SET nsfw = 1, title = 'topic' WHERE id = ?").run(id);
  db.prepare('UPDATE messages SET user_id = NULL WHERE id = ?').run(id);
  assert.deepEqual(indexData(), data, 'non-content updates leave the index untouched');
  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(after, id);
  assert.deepEqual(matches(after), [id]);
  assert.deepEqual(matches(before), []);
}

test('a new index re-indexes a message only when its content changes', () => {
  assert.match(triggerSql(), /AFTER UPDATE OF content ON messages/);
  assertOnlyContentReindexes(post('apricot'), 'apricot', 'blueberry');
});

test('boot narrows the update trigger of an existing index without rebuilding it', () => {
  db.exec(`
    DROP TRIGGER messages_au;
    CREATE TRIGGER messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
      INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
    END;
  `);
  const id = post('cranberry');
  const data = indexData();
  ensureSearchIndex(db);
  assert.match(triggerSql(), /AFTER UPDATE OF content ON messages/);
  assert.deepEqual(indexData(), data, 'no rebuild');
  assertOnlyContentReindexes(id, 'cranberry', 'damson');
});
