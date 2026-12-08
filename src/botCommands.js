'use strict';

// Slash commands a bot registers with its token. Members of the bot's channel
// download all of them each time the app starts (/api/bot-commands), so one
// bot gets at most 100, Discord's limit for an app's global slash commands.
const MAX_BOT_COMMANDS = 100;

// A name the bot already has is replaced, so it never counts against the
// limit.
function commandLimitReached(db, webhookId, command) {
  if (db.prepare('SELECT 1 FROM bot_commands WHERE webhook_id = ? AND command = ?').get(webhookId, command)) return false;
  return db.prepare('SELECT COUNT(*) AS n FROM bot_commands WHERE webhook_id = ?').get(webhookId).n >= MAX_BOT_COMMANDS;
}

module.exports = { MAX_BOT_COMMANDS, commandLimitReached };
