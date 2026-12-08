// A jump back to where you stopped reading in a busy channel.
//
// A channel opens on its newest page of 80 messages. With more unread than
// that, the last message you read is not on the page, so the NEW MESSAGES
// line has nowhere to go, and opening the channel has already marked it read.
// The server then says how many messages are unread, which is the first and
// when it was sent, and a bar over the feed offers to jump back. Jump goes to
// the first unread message, loading the page around it if need be, and draws
// the line before it.
// Scrolling up to that message, Escape, or the bar's × (mark as read) takes
// the bar away. The server works this out from the read position as it stood
// when the page was asked for, which switchChannel moves on only afterwards.

export default {

_setupUnreadBar() {
  const feed = document.getElementById('messages');
  if (!feed) return;
  feed.addEventListener('scroll', () => this._checkUnreadReached(), { passive: true });
},

// A channel's newest page came back (the message-history handler). A page
// with no count leaves a bar already showing alone. A page for a channel
// already left offers none: the handler can still be decrypting a DM's page
// when you switch.
_offerUnreadJump(data) {
  if (!(data.unreadCount > 0) || data.channelCode !== this.currentChannel) return;
  // A calendar shows its month: no feed to jump in. (The server leaves
  // forums out.)
  if (this._channelView) return;
  this._unreadMark = { first: data.unreadFirstId, count: data.unreadCount, since: data.unreadSince };
  this._showUnreadBar();
},

_showUnreadBar() {
  const mark = this._unreadMark;
  const feed = document.getElementById('messages');
  if (!feed) return;
  document.getElementById('unread-bar')?.remove();
  const bar = document.createElement('div');
  bar.id = 'unread-bar';
  bar.className = 'unread-bar';
  const jump = document.createElement('button');
  jump.type = 'button';
  jump.className = 'unread-bar-jump';
  const text = document.createElement('span');
  // The server stops counting at 1000, as it does for the sidebar badge.
  const count = mark.count >= 1000 ? '1000+' : mark.count;
  text.textContent = t(mark.count === 1 ? 'messages.unread_bar_one' : 'messages.unread_bar_other',
    { count, time: this._formatTime(mark.since) });
  const label = document.createElement('span');
  label.className = 'unread-bar-jump-label';
  label.textContent = t('messages.unread_bar_jump');
  jump.append(text, label);
  jump.addEventListener('click', () => this._jumpToUnread(mark.first));
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'unread-bar-close';
  close.title = t('messages.unread_bar_mark_read');
  close.setAttribute('aria-label', close.title);
  close.textContent = '×';
  close.addEventListener('click', () => this._hideUnreadBar());
  bar.append(jump, close);
  feed.parentNode.insertBefore(bar, feed);
},

// Takes the bar away. True when one was showing, so Escape can stop there.
_hideUnreadBar() {
  this._unreadMark = null;
  const bar = document.getElementById('unread-bar');
  if (!bar) return false;
  bar.remove();
  return true;
},

_jumpToUnread(first) {
  this._hideUnreadBar();
  const loaded = document.getElementById('messages').querySelector(`[data-msg-id="${first}"]`);
  // Not loaded: the page around it comes back to the message-history
  // handler, which lands there (_unreadJumpLanding).
  if (!loaded) this._unreadJump = first;
  this._jumpToMessage(first);
  if (loaded) this._drawUnreadLine(first);
},

// A page around a message came back (the message-history handler): whether
// it answers the jump back to unread. Any such page ends the wait for one.
_answersUnreadJump(asked) {
  const unread = asked === this._unreadJump;
  this._unreadJump = null;
  return unread;
},

// The jump back to unread lands on the first unread message, or on the next
// one should it have gone since, and the line is drawn before it once the
// page is in. A page that stops short of both (the message has been moved
// since into a thread far back) has none to land on: null, and the view
// shows the end of the page with no line.
_unreadJumpLanding(first, messages) {
  this._jumpTargetId = messages.find(m => m.id >= first)?.id || null;
  return this._jumpTargetId;
},

// Scrolled up as far as the first unread message: the bar has done its job,
// and the line goes in before that message.
_checkUnreadReached() {
  if (!this._unreadMark) return;
  const feed = document.getElementById('messages');
  const first = this._unreadMark.first;
  const el = feed.querySelector(`[data-msg-id="${first}"]`);
  if (!el || el.getBoundingClientRect().top < feed.getBoundingClientRect().top) return;
  this._hideUnreadBar();
  this._drawUnreadLine(first);
},

_drawUnreadLine(id) {
  const el = id && document.getElementById('messages').querySelector(`[data-msg-id="${id}"]`);
  if (!el || document.getElementById('new-messages-divider')) return;
  el.before(this._newMessagesDivider());
},

};
