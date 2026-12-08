// Makes the copy of the database that goes into a backup, in a worker thread
// started by src/routes/backup.js. VACUUM INTO, the scrub and the VACUUM take
// longer the bigger the database, and on the main thread the server could
// answer nothing else until they were done.

const { workerData } = require('worker_threads');
const Database = require('better-sqlite3');

const { dbPath, tmpDb, includeDms } = workerData;

// Its own connection, read-only: VACUUM INTO reads a consistent snapshot while
// the server goes on writing.
const live = new Database(dbPath, { readonly: true });
try {
  const safePath = tmpDb.replace(/'/g, "''");
  live.prepare(`VACUUM INTO '${safePath}'`).run();
} finally {
  live.close();
}

const tmp = new Database(tmpDb);
try {
  // Two-factor secrets and one-time codes never leave the server. With
  // someone's secret, whoever held the backup could make their codes,
  // and an admin could reset that person's password and log in as
  // them, which two-factor exists to stop. A restored server has 2FA
  // off for everyone until each person turns it on again; passwords
  // stay (bcrypt hashes) so people can still log in.
  tmp.exec(`UPDATE users SET totp_secret = NULL, totp_enabled = 0, temp_password_hash = NULL, must_change_password = 0`);
  tmp.exec('DELETE FROM totp_backup_codes');
  tmp.exec('DELETE FROM account_recovery_codes');
  // If DMs are NOT included, scrub them from the cloned DB so the backup
  // doesn't ship encrypted-but-still-private DM ciphertext (or attachment
  // refs) to wherever the admin stores their backup files.
  if (!includeDms) {
    // This is the backup's own copy, not the live database, so the
    // trigger that keeps protected messages must not stop leaving
    // DMs out. A restore installs it again at startup.
    tmp.exec('DROP TRIGGER IF EXISTS messages_keep_protected');
    tmp.exec('DELETE FROM messages WHERE channel_id IN (SELECT id FROM channels WHERE is_dm = 1)');
    tmp.exec('DELETE FROM channels WHERE is_dm = 1');
  }
  tmp.exec('VACUUM');
} finally {
  tmp.close();
}
