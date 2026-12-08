// The thread panel follows new replies only while you are reading the newest.
//
// Every reply used to scroll the panel to the bottom, so someone reading a
// busy thread from the start was pulled away each time the others posted.
// Now a reply keeps the view where it is unless the reader was already at
// the bottom (the same 40px rule the chat feed uses, app-feed-anchor.js).
// Your own reply always takes you down. Replies that arrive while you are
// scrolled up are counted on a button at the foot of the panel, which also
// works as "jump to latest" once you are far from the end. The pop-out
// thread is the same panel, so it behaves the same.
//
// A thread opens on its newest replies, a page at a time (THREAD_PAGE in
// src/db/messageThreads.js). Scrolling near the top fetches the page before
// them and puts it above without moving what you are reading.

// How far from the end the jump button appears with nothing new to count.
const JUMP_SHOW_PX = 400;
// How near the top an older page is fetched, as in the channel.
const OLDER_PX = 200;
// A page asked for and never answered (the server drops requests over its
// flood limit) may be asked for again after this long.
const OLDER_RETRY_MS = 5000;
// The wait before each page fetched without the reader scrolling, and the
// least time from one page coming in to scrolling asking for the next. The
// server allows an account 60 requests in 10 s, shared with most other
// events (FLOOD_LIMITS in src/socketHandlers/index.js), so these use at most
// 40.
const OLDER_CHAIN_MS = 250;

export default {

_setupThreadScroll() {
  const box = document.getElementById('thread-messages');
  const btn = document.getElementById('thread-jump-latest');
  if (!box || !btn) return;
  this._threadUnseen = 0;
  box.addEventListener('scroll', () => {
    if (this._threadGap(box) <= 40) this._threadUnseen = 0;
    this._updateThreadJump();
    // A blog topic opens at the top and fetches every page by itself
    // (_threadLoadMore); scrolling there only asks again for one never
    // answered. A forum topic's post can hold the view at the top while a
    // page goes in under it, so scrolling too waits OLDER_CHAIN_MS after the
    // last page came in.
    const paced = Date.now() - (this._threadOlderAt || 0) >= OLDER_CHAIN_MS;
    if (box.scrollTop < OLDER_PX && paced && (!this._forumBlogThread || this._threadOlderAsked)) this._threadLoadOlder();
  }, { passive: true });
  btn.addEventListener('click', () => this._threadJumpToLatest());
},

_threadGap(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight;
},

// A reply was just added at the end. gapBefore is how far from the end the
// reader was before it went in.
_threadAfterLiveReply(box, gapBefore, msg) {
  const mine = !!(msg && this.user && msg.user_id != null && msg.user_id === this.user.id);
  const blog = !!this._forumBlogThread;
  const follow = this._feedShouldStick({ live: true, coupled: mine, gapBefore, startsAtEnd: !blog, scrolled: box.scrollTop > 0 });
  if (follow) {
    box.scrollTop = box.scrollHeight;
    this._threadUnseen = 0;
  } else if (!mine) {
    this._threadUnseen = (this._threadUnseen || 0) + 1;
  }
  this._updateThreadJump();
},

// A thread was just opened or loaded again: nothing is waiting.
_resetThreadJump() {
  this._threadUnseen = 0;
  this._updateThreadJump();
},

_threadJumpToLatest() {
  const box = document.getElementById('thread-messages');
  if (!box) return;
  box.scrollTop = box.scrollHeight;
  this._threadUnseen = 0;
  this._updateThreadJump();
},

// The thread was drawn from its newest page: remember where it starts.
_threadPaged(data) {
  const first = data.messages && data.messages[0];
  this._threadOldestId = first ? first.id : null;
  this._threadHasMore = !!(data.hasMore && first);
  this._threadOlderAsked = 0;
  this._threadJumpPending = null;
},

_threadLoadOlder() {
  const parentId = Number(this._activeThreadParent);
  if (!this._threadHasMore || !parentId || !this._threadOldestId) return;
  if (this._threadOlderAsked && Date.now() - this._threadOlderAsked < OLDER_RETRY_MS) return;
  this._threadOlderAsked = Date.now();
  this.socket.emit('get-thread-messages', { parentId, before: this._threadOldestId });
},

// A blog topic lays out its whole post, and the reply a mention, link or
// reply line points at may be further back: either keeps fetching until it
// is in.
_threadLoadMore() {
  const more = () => this._forumBlogThread || this._threadJumpPending;
  if (more()) setTimeout(() => { if (more()) this._threadLoadOlder(); }, OLDER_CHAIN_MS);
},

// An older page came back. Each reply goes in above the ones already in its
// place (the thread, or a blog topic's post and comments), oldest first.
async _threadOlderPage(data) {
  const current = () => Number(data.parentId) === Number(this._activeThreadParent) && Number(data.before) === Number(this._threadOldestId);
  if (!current()) return;
  const messages = data.messages || [];
  if (messages.length) {
    try { await this._decryptMessages(messages, data.channelCode || this.currentChannel); } catch (err) { console.warn('[Thread] could not decrypt older thread messages', err); }
  }
  const box = document.getElementById('thread-messages');
  if (!box || !current()) return;
  this._threadOldestId = messages.length ? messages[0].id : null;
  this._threadHasMore = !!(data.hasMore && messages.length);
  this._threadOlderAsked = 0;
  this._threadOlderAt = Date.now();
  // A blog topic's pictures in this page bring their votes, which their
  // bars show as they go in (app-forum-picture-votes.js).
  this._forumPieceVotesLoad?.(data.pieceVotes, true);
  const above = new Map();
  const older = (target) => {
    if (!above.has(target)) above.set(target, target.querySelector(':scope > .thread-message'));
    return above.get(target);
  };
  this._threadKeepPlace(box, () => messages.forEach(msg => this._appendThreadMessage(msg, { older })));
  this._forumBlogRehome?.();
  this._updateThreadJump();
  if (this._threadJumpPending) {
    this._threadJumpTarget = this._threadJumpPending;
    this._threadJumpPending = null;
    this._threadJumpToMention?.();
  }
  this._threadLoadMore();
},

// Keeps the first reply in view where it was while run() adds above it.
// Safari has no scroll anchoring and would jump; other browsers may have
// held it already, which leaves nothing to correct.
_threadKeepPlace(box, run) {
  const top = box.getBoundingClientRect().top;
  const seen = [...box.querySelectorAll('.thread-topic-body, .thread-message')].find(el => {
    const r = el.getBoundingClientRect();
    return r.height > 0 && r.bottom > top;
  });
  const before = seen ? seen.getBoundingClientRect().top : 0;
  run();
  if (seen && seen.isConnected) box.scrollTop += seen.getBoundingClientRect().top - before;
},

_updateThreadJump() {
  const box = document.getElementById('thread-messages');
  const btn = document.getElementById('thread-jump-latest');
  const label = document.getElementById('thread-jump-count');
  if (!box || !btn) return;
  const n = this._threadUnseen || 0;
  const show = n > 0 || this._threadGap(box) > JUMP_SHOW_PX;
  btn.classList.toggle('visible', show);
  btn.classList.toggle('has-count', n > 0);
  const text = n > 0 ? t(n === 1 ? 'thread_runtime.new_replies_one' : 'thread_runtime.new_replies_other', { count: n > 99 ? '99+' : n }) : '';
  if (label) label.textContent = text;
  btn.title = text || t('thread_runtime.jump_latest');
},

};
