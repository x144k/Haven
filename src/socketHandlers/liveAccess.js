'use strict';

// Taking someone out of a channel's live side when they lose access to it.
// Deleting the membership row stops the next request, but a socket already in
// `channel:<code>` keeps receiving the feed, and one in the voice call keeps
// hearing it (and is moved along when the code rotates). Every path that
// removes access calls cutOff, or dropFromVoice when only the call is at
// stake, so the live side follows the database.

const { getActiveMute, muteNotice } = require('../db/messagePosting');

module.exports = function createLiveAccess({ io, db, state, handleVoiceLeave }) {
  const { voiceUsers, pendingVoiceLeave } = state;

  function socketsOf(userId) {
    const out = [];
    for (const [, s] of io.of('/').sockets) {
      if (s.user && s.user.id === userId) out.push(s);
    }
    return out;
  }

  // Ends the user's place in the voice call of each channel. Their client is
  // told with voice-kicked, which it already handles by leaving the call.
  function dropFromVoice(userId, codes, reason = 'You no longer have access to this channel') {
    for (const code of codes || []) {
      if (!code) continue;
      const room = voiceUsers.get(code);
      const entry = room && room.get(userId);
      if (entry) {
        const pendingKey = `${userId}:${code}`;
        const pending = pendingVoiceLeave && pendingVoiceLeave.get(pendingKey);
        if (pending) {
          clearTimeout(pending.timer);
          pendingVoiceLeave.delete(pendingKey);
        }
        const live = io.of('/').sockets.get(entry.socketId);
        const voiceSocket = live || {
          id: entry.socketId,
          user: { id: userId, displayName: entry.username, isBot: !!entry.isBot, webhookId: entry.webhookId },
          leave() {},
        };
        handleVoiceLeave(voiceSocket, code);
        if (live) live.emit('voice-kicked', { channelCode: code, reason });
      }
      for (const s of socketsOf(userId)) s.leave(`voice:${code}`);
    }
  }

  // Out of the text rooms and the voice calls of these channels, on every
  // device the user has open.
  function cutOff(userId, codes, reason) {
    const list = (codes || []).filter(Boolean);
    if (!list.length) return;
    for (const s of socketsOf(userId)) {
      for (const code of list) {
        s.leave(`channel:${code}`);
        if (s.currentChannel === code) s.currentChannel = null;
      }
    }
    for (const code of list) {
      const users = state.channelUsers.get(code);
      if (users) users.delete(userId);
    }
    dropFromVoice(userId, list, reason);
  }

  // A timeout keeps someone out of the server's voice rooms as well as its
  // text, so giving one ends their call there, with the notice a refused
  // join gets. A DM call goes on, as their DMs do (#5640). Every path that
  // gives a timeout calls this once the mute is written.
  function dropTimedOut(userId) {
    const notice = muteNotice(getActiveMute(db, userId));
    if (!notice) return;
    const codes = [];
    for (const [code, room] of voiceUsers) {
      if (!room.has(userId)) continue;
      const ch = db.prepare('SELECT is_dm FROM channels WHERE code = ?').get(code);
      if (!(ch && ch.is_dm)) codes.push(code);
    }
    dropFromVoice(userId, codes, notice);
  }

  return { socketsOf, dropFromVoice, cutOff, dropTimedOut };
};
