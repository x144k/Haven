'use strict';

// A bot registers at most 100 slash commands. Members of its channel
// download all of them each time the app starts.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { MAX_BOT_COMMANDS, commandLimitReached } = require('../src/botCommands');

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE bot_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      webhook_id INTEGER NOT NULL,
      command TEXT NOT NULL,
      description TEXT DEFAULT '',
      subcommands_json TEXT DEFAULT NULL,
      UNIQUE(webhook_id, command)
    );
  `);
  return db;
}

// What POST /api/webhooks/:token/commands does with a cleaned name.
function register(db, webhookId, cmd) {
  if (commandLimitReached(db, webhookId, cmd)) return false;
  db.prepare('INSERT OR REPLACE INTO bot_commands (webhook_id, command, description, subcommands_json) VALUES (?, ?, ?, ?)').run(webhookId, cmd, '', null);
  return true;
}

test('the 101st new name is refused, and the bot keeps 100', () => {
  const db = freshDb();
  assert.equal(MAX_BOT_COMMANDS, 100);
  for (let i = 0; i < 100; i++) assert.equal(register(db, 1, 'cmd' + i), true, 'cmd' + i);
  assert.equal(register(db, 1, 'onemore'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bot_commands WHERE webhook_id = 1').get().n, 100);
});

test('a full bot can still update a name it has, and another bot is not affected', () => {
  const db = freshDb();
  for (let i = 0; i < 100; i++) register(db, 1, 'cmd' + i);
  assert.equal(register(db, 1, 'cmd42'), true);
  assert.equal(register(db, 2, 'onemore'), true);
  db.prepare("DELETE FROM bot_commands WHERE webhook_id = 1 AND command = 'cmd0'").run();
  assert.equal(register(db, 1, 'onemore'), true, 'a freed slot can be used again');
});

test('the register route checks the limit before it writes', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = src.indexOf("app.post('/api/webhooks/:token/commands'");
  const end = src.indexOf('\n});', start);
  assert.ok(start !== -1 && end !== -1);
  const handler = src.slice(start, end);
  const check = handler.indexOf('commandLimitReached(getDb(), webhook.id, cmd)');
  assert.ok(check !== -1, 'the handler calls commandLimitReached');
  assert.ok(check < handler.indexOf('INSERT OR REPLACE INTO bot_commands'));
});
