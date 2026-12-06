// Keyword Notify: messages that contain one of your keywords are highlighted,
// and when one arrives somewhere you are not looking, Haven alerts you the
// way a mention does (sound, and a notification while the window is in the
// background). Your own messages never count, and an encrypted DM is skipped
// because its text cannot be read before it is drawn.

const MAX_KEYWORDS = 100;
const REGEX = /^\/(.+)\/([imsu]*)$/;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One RegExp per keyword line; a broken /pattern/ is skipped.
export function compileKeywords(text, { caseSensitive = false, wholeWord = true } = {}, onError = () => {}) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (out.length >= MAX_KEYWORDS) break;
    const regex = REGEX.exec(line);
    try {
      if (regex) {
        const flags = new Set(regex[2]);
        if (!caseSensitive) flags.add('i');
        out.push(new RegExp(regex[1], [...flags].join('')));
      } else {
        const body = wholeWord ? `(?<![\\p{L}\\p{N}_])${escape(line)}(?![\\p{L}\\p{N}_])` : escape(line);
        out.push(new RegExp(body, caseSensitive ? 'u' : 'iu'));
      }
    } catch (err) {
      onError(line, err);
    }
  }
  return out;
}

let rules = [];

const matches = (content) => typeof content === 'string' && rules.some(rule => rule.test(content));

function compile(ctx) {
  rules = compileKeywords(ctx.settings.keywords, ctx.settings, (line, err) => ctx.warn(`skipped the keyword ${line}:`, err.message));
}

function mark(el, userId, content, ctx) {
  const mine = String(userId) === String(ctx.app?.user?.id);
  el.classList.toggle('hp-keyword-hit', !mine && matches(content));
}

function markAll(ctx) {
  for (const el of document.querySelectorAll('[data-msg-id][data-raw-content]')) mark(el, el.dataset.userId, el.dataset.rawContent, ctx);
}

export default {
  id: 'KeywordNotify',
  settings: {
    keywords: {
      type: 'string', multiline: true, rows: 5, maxLength: 4000, label: 'Keywords', default: '',
      placeholder: 'haven\nrelease night\n/\\bv\\d+\\.\\d+\\b/',
      description: 'One word or phrase per line. Write /pattern/flags for a regular expression.',
    },
    wholeWord: { type: 'boolean', label: 'Whole words only', default: true, description: '"cat" then matches "cat" but not "category".' },
    caseSensitive: { type: 'boolean', label: 'Match upper and lower case exactly', default: false },
    notify: { type: 'boolean', label: 'Alert me like a mention', default: true, description: 'A sound, and a notification while Haven is in the background.' },
  },
  styles: `
    .hp-keyword-hit { background: color-mix(in srgb, var(--accent) 9%, transparent); box-shadow: inset 2px 0 0 var(--accent); }
  `,
  start(ctx) { compile(ctx); markAll(ctx); },
  stop() {
    rules = [];
    for (const el of document.querySelectorAll('.hp-keyword-hit')) el.classList.remove('hp-keyword-hit');
  },
  onSettingsChange(key, value, ctx) {
    if (key === 'notify') return;
    compile(ctx);
    markAll(ctx);
  },
  renderMessage(el, msg, ctx) {
    if (rules.length || el.classList.contains('hp-keyword-hit')) mark(el, msg.user_id, msg.content, ctx);
  },
  socket: {
    'new-message'(data, ctx) {
      const msg = data?.message;
      const code = data?.channelCode;
      const app = ctx.app;
      if (!msg || !code || !app || !rules.length || !ctx.settings.notify) return;
      if (String(msg.user_id) === String(app.user?.id) || window.HavenE2E?.isEncrypted?.(msg.content)) return;
      if (!matches(msg.content)) return;
      const focused = document.hasFocus();
      if (focused && code === app.currentChannel) return;
      // A real mention alerts on its own.
      const me = String(app.user?.username || '').toLowerCase();
      if (me && String(msg.content).toLowerCase().includes(`@${me}`)) return;
      app.notifications?.play?.('mention');
      if (!focused) { app._fireNativeNotification?.(msg, code, { isMention: true }); return; }
      const channel = app.channels?.find?.(c => c.code === code);
      const where = channel?.is_dm ? ctx.t('plugins.KeywordNotify.in_dm', 'a direct message') : `#${channel?.name || code}`;
      const who = app._getNickname?.(msg.user_id, msg.username) || msg.username || '';
      ctx.toast(ctx.t('plugins.KeywordNotify.toast', '{{user}} used a keyword in {{channel}}', { user: who, channel: where }), 'info');
    },
  },
};
