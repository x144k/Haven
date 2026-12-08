'use strict';

// Guest accounts (#5381) are ephemeral. The socket disconnect handler deletes
// one 5 seconds after its last socket is gone, but a guest who never opens a
// socket never reaches that handler, and one still connected when the server
// stops or crashes can lose that timer with the process. The sweep removes
// those rows too; it runs at startup and then every hour.

const { keptSql } = require('./protectedMessages');

// A guest's token from /guest-login lasts 12 hours (src/auth.js). The sweep
// only takes guests at least that old, so it leaves a guest whose socket opens
// a moment after the guest-login reply, or who reconnects after a restart
// within those 12 hours. A guest who renamed holds a session-length token
// (socketHandlers/users.js) and is swept too once 12 hours old if offline.
const SWEEP_AFTER_HOURS = 12;

/** Deletes guest account `guestId`, which frees the username. Cascade FKs
 *  purge their (mostly empty) chat history. Protected messages outlive the
 *  guest, unattributed, the way an account deletion keeps them. */
function deleteGuest(db, guestId) {
  db.transaction(() => {
    db.prepare(`UPDATE messages SET user_id = NULL WHERE id IN (SELECT m.id FROM messages m WHERE m.user_id = ? AND ${keptSql('m')})`).run(guestId);
    db.prepare('DELETE FROM users WHERE id = ? AND is_guest = 1').run(guestId);
  })();
}

/** Deletes guests created at least SWEEP_AFTER_HOURS ago that have no live socket.
 *  `onlineIds` is a Set of the user ids connected right now. Returns the
 *  { id, username } rows it removed. */
function sweepGuests(db, onlineIds) {
  const stale = db.prepare(
    `SELECT id, username FROM users WHERE is_guest = 1 AND datetime(created_at) <= datetime('now', '-${SWEEP_AFTER_HOURS} hours')`
  ).all();
  const removed = [];
  for (const guest of stale) {
    if (onlineIds.has(guest.id)) continue;
    try {
      deleteGuest(db, guest.id);
      removed.push(guest);
    } catch (err) {
      console.warn(`[guest-cleanup] failed for ${guest.username}:`, err.message);
    }
  }
  return removed;
}

module.exports = { deleteGuest, sweepGuests };
