// Mention Highlight: a message that pings you gets a tinted row with a bar
// down its left edge, so it stands out when you scroll back. A ping is a
// chip the app marks in the message's text (an @mention of your name or of
// a role you hold, @everyone or @here; app-message-content.js) or a reply
// to one of your messages. With @Role mentions off under Notifications, a
// role ping counts as an ordinary message, as it does for sounds. Your own
// messages never count. Every reply to you counts: the reply bell the
// sender can switch off only decides the push and is not kept with the
// message (app-reply-ping.js).

const HIT = 'hp-mention-hit';
const ROWS = '.message, .message-compact';

// Rows drawn as a reply to you, since an edit redraws only the text and
// does not say what the message replies to (app-socket-events.js).
const repliesToMe = new WeakSet();

function mark(el, msg, app) {
  if (!app || !el.matches(ROWS)) return;
  const me = String(app.user?.id);
  if (msg.replyContext) repliesToMe[String(msg.replyContext.user_id) === me ? 'add' : 'delete'](el);
  // Some edits do not say whose message it is (a role menu's); the row does.
  const author = msg.user_id ?? el.dataset.userId;
  // Chips in the text itself, not in a bot's embeds under it.
  const chips = app.notifications?.roleMentionsEnabled === false
    ? '.message-content .mention-self:not(.mention-role), .message-content .mention-everyone'
    : '.message-content .mention-self, .message-content .mention-everyone';
  el.classList.toggle(HIT, String(author) !== me && (repliesToMe.has(el) || !!el.querySelector(chips)));
}

export default {
  id: 'MentionHighlight',
  // As heavy as .message:hover, a pinned row's look and an official
  // message's, and later in the page, so a ping keeps its look on hover
  // (except a full message in the Windows 95 theme, which paints it grey)
  // and on an official message. The last selector is as heavy as the
  // reader's Off and Colored text looks for official messages
  // (style-messages.css), which would hide it; Colored text keeps its text
  // color.
  styles: `
    .message.hp-mention-hit, .message-compact.hp-mention-hit,
    :root[data-official-style] .message-highlighted.hp-mention-hit {
      background: color-mix(in srgb, var(--warning) 10%, transparent);
      box-shadow: inset 2px 0 0 var(--warning);
    }
  `,
  start(ctx) {
    const app = ctx.app;
    if (!app) return;
    // Rows drawn before this started. The last full draw still says what
    // each of them replies to.
    const drawn = new Map((app._lastRenderedMessages || []).map(m => [String(m?.id), m]));
    for (const el of document.querySelectorAll(ROWS)) mark(el, drawn.get(el.dataset.msgId) || {}, app);
    // A follow-up line becomes a full message when the one above it is
    // deleted, which resets its classes. Replies never fold, so the chips
    // decide.
    ctx.patch.after(app, '_promoteCompactToFull', ([el]) => { mark(el, {}, app); });
  },
  stop() {
    for (const el of document.querySelectorAll(`.${HIT}`)) el.classList.remove(HIT);
  },
  renderMessage(el, msg, ctx) {
    mark(el, msg, ctx.app);
  },
};
