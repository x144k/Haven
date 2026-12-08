// Mention Badges: in the channel list, a count is red only when it holds a
// ping: an @mention of your name or a reply to you that the @ button still
// counts (app-mentions.js), or an unread DM. Other unread counts are plain
// (an announcement channel's stays gold), and every channel with its own
// count gets a bold name. A count or dot that sums a category, a parent
// channel or a tag row turns red when one of its channels holds a ping; a
// muted channel adds nothing there, as in the app's own sums. @everyone,
// @here and role mentions are not on the @ button, so they stay plain.
// The Braid and Amni-Scient file themes, dark and light, fix every channel
// name's weight and color with !important, so there an unread name looks
// like a read one.

const COUNT = ':scope > .channel-badge:not(.channel-badge-bubble):not(.thread-mention-badge)';

function mark(app) {
  const channels = new Map((app.channels || []).map(ch => [ch.code, ch]));
  const mentioned = new Set((app._unseenMentions || []).map(m => m.c));
  const muted = app._mutedChannels?.() || new Set();
  const pinged = [];
  for (const row of document.querySelectorAll('.channel-item[data-code]')) {
    const code = row.dataset.code;
    const badge = row.querySelector(COUNT);
    const on = !!badge && (!!channels.get(code)?.is_dm || mentioned.has(code));
    badge?.classList.toggle('has-mention', on);
    if (on && !muted.has(code)) pinged.push(row.dataset);
  }
  // A sum sits on its category label, tag row or parent row, and the rows
  // drawn under it say so in their data (app-channels.js).
  for (const sum of document.querySelectorAll('.channel-badge-bubble, .channel-badge-nested-dot')) {
    const host = sum.parentElement;
    const at = host.dataset;
    let under = null;
    if (host.classList.contains('category-label')) under = row => row.catGroup === at.category || row.catSubGroup === at.category;
    else if (host.classList.contains('sub-tag-label')) under = row => row.parentCode === at.parentCode && row.subTag === at.tagName;
    else if (at.code) {
      const id = String(channels.get(at.code)?.id);
      under = row => row.parentId === id;
    }
    sum.classList.toggle('has-mention', !!under && pinged.some(under));
  }
}

export default {
  id: 'MentionBadges',
  // Each count rule's three classes outrank a theme's own badge color
  // ([data-theme] .channel-badge), so a ping is red (--danger, as on the
  // sidebar's own .channel-badge-nested-dot.has-mention) in every theme.
  // Announcement counts stay gold (!important); thread mention bells keep
  // their amber.
  styles: `
    .channel-badge:not(.has-mention):not(.thread-mention-badge) { background: var(--bg-tertiary); color: var(--text-primary); }
    .channel-badge.has-mention:not(.thread-mention-badge) { background: var(--danger); color: var(--danger-text); }
    .channel-item:has(> .channel-badge:not(.channel-badge-bubble):not(.thread-mention-badge)) > .channel-name { color: var(--text-primary); font-weight: 600; }
  `,
  start(ctx) {
    const app = ctx.app;
    if (!app) return;
    const remark = () => { mark(app); };
    // Runs once the counts are drawn: at the end of each count change
    // (_updateBadge) and of folding a category, parent or tag row, and
    // when _renderChannels has drawn the list's counts.
    ctx.patch.after(app, '_updateNestedIndicators', remark);
    // Every change to the @ button's list. A mention in another channel is
    // counted after its badge is drawn (app-socket-channels.js).
    ctx.patch.after(app, '_mentionsPersist', remark);
    mark(app);
  },
  stop() {
    for (const el of document.querySelectorAll('.channel-badge.has-mention, .channel-badge-nested-dot.has-mention')) el.classList.remove('has-mention');
  },
};
