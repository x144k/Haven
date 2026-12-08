// ── Pure utilities and constants (no io/db dependency) ──

// Normalize SQLite timestamps to UTC ISO 8601
// SQLite CURRENT_TIMESTAMP produces UTC without 'Z' suffix;
// browsers mis-interpret bare datetime strings as local time.
function utcStamp(s) {
  if (!s || s.endsWith('Z')) return s;
  return s.replace(' ', 'T') + 'Z';
}

// PiP DMs can edit or delete in a different channel from the one the socket has open.
function editChannelCode(raw, currentChannel) {
  const code = typeof raw === 'string' ? raw.trim() : '';
  return /^[a-f0-9]{8}$/i.test(code) ? code : currentChannel;
}

// ── Input validation helpers ────────────────────────────
function isString(v, min = 0, max = Infinity) {
  return typeof v === 'string' && v.length >= min && v.length <= max;
}

function isInt(v) {
  return Number.isInteger(v);
}

// ── Server-side HTML sanitization (strip dangerous tags/attrs) ──
// Belt-and-suspenders: client escapes HTML, but server strips anything that
// could be rendered as executable HTML in case of client-side bugs.
// Each tag pattern looks ahead lazily for its closer. An opener with no
// closer after it used to rescan the rest of the string, so a run of them
// made sanitizing quadratic in the message length. Each pattern now runs
// only on the part that ends at its last closer, found by the regex beside
// it. Every match ends at a closer, so none is lost, and no scan reaches
// past that point into a run of unclosed openers.
const DANGEROUS_TAGS = [
  [/<script[\s>][\s\S]*?<\/script>/gi, /^[\s\S]*<\/script>/i],
  [/<iframe[\s>][\s\S]*?<\/iframe>/gi, /^[\s\S]*<\/iframe>/i],
  [/<object[\s>][\s\S]*?<\/object>/gi, /^[\s\S]*<\/object>/i],
  [/<embed[\s>][\s\S]*?(?:\/>|>)/gi, /^[\s\S]*>/],
  [/<style[\s>][\s\S]*?<\/style>/gi, /^[\s\S]*<\/style>/i],
  [/<meta[\s>][\s\S]*?(?:\/>|>)/gi, /^[\s\S]*>/],
  [/<form[\s>][\s\S]*?<\/form>/gi, /^[\s\S]*<\/form>/i],
  [/<link[\s>][\s\S]*?(?:\/>|>)/gi, /^[\s\S]*>/],
];

function sanitizeText(str) {
  if (typeof str !== 'string') return '';
  // Strip dangerous HTML tags/attributes as defense-in-depth.
  // Do NOT entity-encode here; the client handles its own escaping when
  // rendering via _escapeHtml(). Entity-encoding on the server would cause
  // double-encoding (e.g. ' → &#39; stored → &amp;#39; after client escape).
  for (const [tag, throughLastCloser] of DANGEROUS_TAGS) {
    const head = throughLastCloser.exec(str);
    if (head) str = head[0].replace(tag, '') + str.slice(head[0].length);
  }
  return str
    .replace(/\bon\w+\s*=\s*["'][^"']*["']/gi, '')
    .replace(/javascript\s*:/gi, '');
}

// Soundboard display names: letters/numbers (any script), spaces, _/-, and emoji
// (incl. ZWJ sequences / VS16, flags, and the # and * keycaps). An ASCII-only
// strip used to drop emoji before they reached the DB, while the client toast
// still showed the typed name.
function sanitizeSoundName(raw) {
  if (typeof raw !== 'string') return '';
  let name = raw.normalize('NFC').trim()
    .replace(/[^\p{L}\p{N}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D\uFE0F#* _-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = [...name];
  if (chars.length > 30) name = chars.slice(0, 30).join('');
  return name;
}

// ── Validate /uploads/ path (prevent path traversal) ──
function isValidUploadPath(value) {
  if (!value || typeof value !== 'string') return false;
  // Must start with /uploads/ and contain only safe filename characters (no ../ or special chars)
  return /^\/uploads\/[\w\-.]+$/.test(value);
}

// ── Display names (#5509) ───────────────────────────────
// Letters, numbers and combining marks from any script, plus underscore and
// space. Widened from ASCII so people can write their own name in their own
// language, without giving up what the old charset was really buying:
//   - no dots, slashes or colons, so a display name still cannot carry a
//     working URL (the reason the ASCII rule existed).
//   - no format characters. Zero-width joiners and bidi overrides are Cf, not
//     letters, so they cannot pass. Two display names can never differ by
//     something nobody can see, and nobody can flip the sidebar to RTL.
// Homoglyphs remain possible (Cyrillic "а" reads as Latin "a"). No charset
// fixes that; the automod deny-list is what reserves names like "Admin".
const DISPLAY_NAME_ALLOWED = /^[\p{L}\p{N}\p{M}_ ]+$/u;

// Vietnamese and several Indic scripts legitimately stack marks on one base.
// Past three in a row it is Zalgo, which climbs out of the message row and
// over the rest of the UI.
const DISPLAY_NAME_MARK_RUN = /\p{M}{4,}/u;

const DISPLAY_NAME_MIN = 2;
const DISPLAY_NAME_MAX = 20;

/**
 * Validate a display name and return its canonical form.
 * Returns { value } on success, or { error } carrying a user-facing message.
 */
function normalizeDisplayName(raw) {
  const tooLong = `Display name must be ${DISPLAY_NAME_MIN}-${DISPLAY_NAME_MAX} characters`;
  if (typeof raw !== 'string') return { error: tooLong };

  // NFC first. The same name typed two ways (composed vs decomposed) becomes
  // one string, so the length below counts what the user actually sees and the
  // duplicate-name check compares like with like.
  const value = raw.normalize('NFC').trim().replace(/\s+/g, ' ');

  // Code points, not UTF-16 units, or scripts outside the BMP would be charged
  // double for characters that occupy one column.
  const length = [...value].length;
  if (length < DISPLAY_NAME_MIN || length > DISPLAY_NAME_MAX) return { error: tooLong };

  if (!DISPLAY_NAME_ALLOWED.test(value)) {
    return { error: 'Letters, numbers, underscores, and spaces only' };
  }
  if (DISPLAY_NAME_MARK_RUN.test(value)) {
    return { error: 'Too many stacked accent marks' };
  }
  return { value };
}

// ── Border fit (op log) sanitization ──
// The pfp-overlay editor produces an ordered list of fraction-based ops that
// get rendered as inline CSS on every viewer's client. This is the trust gate:
// coerce every field to a finite number clamped to its documented range and
// drop anything with an unknown type, so nothing arbitrary reaches a style
// attribute. Returns a clean array (possibly empty) or null if the input is not
// an array.
function sanitizeBorderTransform(raw) {
  if (!Array.isArray(raw)) return null;
  const num = (v, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.min(hi, Math.max(lo, n));
  };
  const pair = (p, lo, hi) => {
    if (!Array.isArray(p) || p.length !== 2) return null;
    const x = num(p[0], lo, hi), y = num(p[1], lo, hi);
    return (x === null || y === null) ? null : [x, y];
  };
  const out = [];
  for (const op of raw) {
    if (out.length >= 200) break; // sane cap on log length
    if (!op || typeof op !== 'object') continue;
    if (op.type === 'crop') {
      const top = num(op.top, 0, 0.49), right = num(op.right, 0, 0.49),
            bottom = num(op.bottom, 0, 0.49), left = num(op.left, 0, 0.49);
      if ([top, right, bottom, left].some(v => v === null)) continue;
      out.push({ type: 'crop', top, right, bottom, left });
    } else if (op.type === 'move') {
      const x = num(op.x, -1, 1), y = num(op.y, -1, 1);
      if (x === null || y === null) continue;
      out.push({ type: 'move', x, y });
    } else if (op.type === 'resize') {
      const scale = num(op.scale, 0.1, 4);
      if (scale === null) continue;
      const anchor = op.anchor === 'corner' ? 'corner' : 'center';
      out.push({ type: 'resize', scale, anchor });
    } else if (op.type === 'rotate') {
      const deg = num(op.deg, -360, 360);
      if (deg === null) continue;
      out.push({ type: 'rotate', deg });
    } else if (op.type === 'opacity') {
      const value = num(op.value, 0.01, 1);
      if (value === null) continue;
      out.push({ type: 'opacity', value });
    } else if (op.type === 'distort') {
      const tl = pair(op.tl, -2, 2), tr = pair(op.tr, -2, 2),
            bl = pair(op.bl, -2, 2), br = pair(op.br, -2, 2);
      if (!tl || !tr || !bl || !br) continue;
      out.push({ type: 'distort', tl, tr, bl, br });
    }
  }
  return out;
}

// Parse the JSON border-fit string stored in the DB back into an op array.
// Returns null on anything malformed so callers can treat it as "no fit".
function parseBorderTransform(str) {
  if (!str || typeof str !== 'string') return null;
  try {
    const clean = sanitizeBorderTransform(JSON.parse(str));
    return (clean && clean.length) ? clean : null;
  } catch {
    return null;
  }
}

// Profile colors (the banner color a member picks, the one their avatar
// gives) are drawn into style attributes on everyone's screen, so only an
// exact #rrggbb is ever kept: no names, no rgb(), nothing a ; or ) can ride
// in on. Anything else comes back null.
function cleanHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

// A profile theme from its two stored colors: both exact, or no theme at all.
function cleanProfileTheme(top, bottom) {
  const t = cleanHexColor(top), b = cleanHexColor(bottom);
  return t && b ? { top: t, bottom: b } : null;
}
const PROFILE_LINKS_MAX = 5, PROFILE_LINK_LABEL_MAX = 32, PROFILE_LINK_URL_MAX = 300;
function cleanProfileLink(link) {
  if (!link || typeof link.label !== 'string' || typeof link.url !== 'string') return null;
  const label = link.label.trim(), raw = link.url.trim();
  if (!label || label.length > PROFILE_LINK_LABEL_MAX || /[\p{Cc}‪-‮⁦-⁩]/u.test(label)) return null;
  if (!/^https:\/\//i.test(raw) || raw.length > PROFILE_LINK_URL_MAX || /[\s\p{Cc}]/u.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname && !u.username && !u.password && u.href.length <= PROFILE_LINK_URL_MAX ? { label, url: u.href } : null;
  } catch {
    return null;
  }
}
function cleanProfileLinks(list) {
  const links = Array.isArray(list) && list.length <= PROFILE_LINKS_MAX ? list.map(cleanProfileLink) : null;
  return links && links.every(Boolean) ? links : null;
}
function profileLinksFromRow(json) {
  try {
    const list = JSON.parse(json || '[]');
    return Array.isArray(list) ? list.slice(0, PROFILE_LINKS_MAX).map(cleanProfileLink).filter(Boolean) : [];
  } catch {
    return [];
  }
}

// All recognized role permissions. Any permission sent by a client that is not here is silently rejected.
const VALID_ROLE_PERMS = [
  'edit_own_messages', 'delete_own_messages', 'delete_message', 'delete_lower_messages', 'move_messages',
  'pin_message', 'archive_messages', 'kick_user', 'mute_user', 'ban_user', 'ban_ip',
  'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels',
  'manage_channel_settings',
  'create_channel', 'create_temp_channel', 'invite_users',
  'upload_files', 'use_voice', 'use_tts', 'send_self_destruct', 'manage_webhooks', 'manage_bots', 'mention_everyone', 'view_history',
  'use_ferry',
  'view_all_members', 'view_all_channels', 'view_channel_members', 'manage_emojis', 'manage_stickers', 'manage_soundboard', 'manage_music_queue',
  'manage_tags', 'manage_badges',
  'promote_user', 'transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'read_only_override',
  'view_audit_log', 'manage_display_names', 'highlight_messages'
];
// Permissions only the server admin may hand out: the socket handlers keep
// them out of reach of non-admins, and server templates never import them.
// Mirrors ADMIN_ONLY_PERMS in public/js/modules/perm-catalog.js.
const ADMIN_ONLY_PERMS = ['transfer_admin', 'manage_roles', 'manage_server', 'delete_channel', 'view_all_channels'];

// ── Idle-online decision (pure, so it can be unit-tested) ──
// Given each online user's timing and live status, return those that have been
// connected and showing green for at least thresholdMs with no deliberate
// activity for at least that long. Away/dnd/invisible are excluded on purpose:
// a real client trips auto-away, so an account that is still 'online' and
// silent after hours is the bot-shaped case we want to surface. Longest-idle
// first. `entries`: [{ id, username, isAdmin, createdAt, onlineSince(ms),
// lastActiveAt(ms), status }].
function filterIdleOnline(entries, thresholdMs, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const out = [];
  for (const e of entries || []) {
    if (!e || e.status !== 'online') continue;
    const onlineForMs = now - e.onlineSince;
    const idleForMs = now - e.lastActiveAt;
    if (onlineForMs < thresholdMs || idleForMs < thresholdMs) continue;
    out.push({
      id: e.id, username: e.username, isAdmin: !!e.isAdmin, createdAt: e.createdAt || null,
      onlineForMs, idleForMs, onlineSince: new Date(e.onlineSince).toISOString()
    });
  }
  out.sort((a, b) => b.idleForMs - a.idleForMs);
  return out;
}

// ── Reply banner author (#5564) ─────────────────────────
// Bot/webhook messages store user_id NULL and the display name on
// webhook_username. A users-table COALESCE alone becomes "[Deleted User]".
// Keep this in sync with how message history formats is_webhook / persona /
// imported_from authors.
function replyAuthorUsername(row) {
  if (!row) return '[Deleted User]';
  if (row.is_webhook) return `[BOT] ${row.webhook_username || 'Bot'}`;
  if (row.imported_from) return row.webhook_username || 'Unknown';
  if (row.persona_username) return row.persona_username;
  return row.username || '[Deleted User]';
}

function toReplyContext(row) {
  if (!row) return null;
  return {
    id: row.id,
    content: row.content,
    user_id: row.user_id,
    username: replyAuthorUsername(row),
  };
}

// A spoiler stays hidden in a notification. The same pattern the client's
// renderer uses, which also leaves `||` inside code alone.
function maskSpoilers(text) {
  return String(text ?? '').replace(/(```[\s\S]*?```|`[^`\n]+`)|\|\|.+?\|\|/g, (m, code) => code || '▒▒▒');
}

// ── Role mentions (#5579) ────────────────────────────────────────
// "@Moderators" pings everyone holding that role, which is @everyone in a
// smaller hat, so a sender without mention_everyone gets the treatment they
// get for @everyone: the text stays, a zero-width space stops the ping.
function stripRoleMentions(content, roleNames) {
  if (typeof content !== 'string' || !content.includes('@')) return content;
  const names = (roleNames || []).map(n => String(n || '').trim()).filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!names.length) return content;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\w@])@(${names.map(esc).join('|')})(?!\\w)`, 'gi');
  return content.replace(re, '@\u200B$1');
}
// The role names to strip for such a sender: every role but those an admin
// opened to everyone ("Allow anyone to @mention this role") and those that
// cannot be @mentioned, which ping nobody. Text that would ping a gated role
// stays defused even where it also names an open one.
const GATED_ROLE_NAMES_SQL = 'SELECT name FROM roles WHERE COALESCE(anyone_can_mention, 0) = 0 AND COALESCE(mentionable, 1) = 1';

// ── Files that go with a deleted message ─────────────────────────
// Deleting a message (or a whole DM) takes the files it attached with it,
// but only files one of `ownerIds` uploaded as an attachment, and only when
// nothing else still points at them. The paths come from the message text
// or, for an encrypted DM, from the client, so without these checks anyone
// could name someone else's avatar, emoji or attachment in a message of their
// own, delete it, and have that file purged for good. Call it after the
// message rows are gone, so they do not count as a reference.
// With `ignoreMessagesAfter` (a message id), only messages older than that
// one keep a file: a link pasted after a self destructing message cannot keep
// its file alive, but a file the sender had already shared in the open stays.
// With `anyOwner`, for the server's own cleanup of messages it has already
// deleted, whose authors may be several people: the file must still be a
// recorded attachment that nothing else points at, or a file from before
// uploads were recorded that nothing points at; it need not be the caller's.
function releasableUploads(db, relPaths, ownerIds, { ignoreMessagesAfter = null, anyOwner = false } = {}) {
  const owners = new Set((ownerIds || []).filter(id => Number.isInteger(id)));
  // A message with no author (one Ferry carried from Discord) may take the
  // files recorded with no owner: the copies Ferry made of that message's
  // Discord files.
  const authorless = (ownerIds || []).some(id => id === null);
  if (!owners.size && !authorless && !anyOwner) return [];
  const ownership = db.prepare('SELECT user_id, scope FROM upload_ownership WHERE rel_path = ?');
  const before = Number.isInteger(ignoreMessagesAfter) ? ignoreMessagesAfter : Number.MAX_SAFE_INTEGER;
  // A protected message keeps its files whenever it was posted.
  // The search index finds the few messages that could name the path, so a
  // delete no longer reads every message; instr still decides. The phrase
  // stops before the path's last word, since a word tokenizer reads text that
  // runs straight on from it (/uploads/x.png好) as one longer word. Without
  // the index (its setup can fail at boot) every message is read, as before.
  let inMessages;
  try {
    const indexed = db.prepare('SELECT 1 FROM messages_fts JOIN messages m ON m.id = messages_fts.rowid WHERE messages_fts MATCH ? AND instr(m.content, ?) > 0 AND (m.id < ? OR m.is_archived = 1) LIMIT 1');
    inMessages = (ref) => indexed.get('"' + ref.replace(/[A-Za-z0-9]+$/, '').replace(/"/g, '""') + '"', ref, before);
  } catch {
    const scan = db.prepare('SELECT 1 FROM messages WHERE instr(content, ?) > 0 AND (id < ? OR is_archived = 1) LIMIT 1');
    inMessages = (ref) => scan.get(ref, before);
  }
  // A poll names its pictures in poll_data, not in its text.
  const inPolls = db.prepare('SELECT 1 FROM messages WHERE poll_data IS NOT NULL AND instr(poll_data, ?) > 0 AND (id < ? OR is_archived = 1) LIMIT 1');
  const usedOutsideMessages = uploadUsedOutsideMessages(db);
  const out = [];
  for (const relPath of new Set(relPaths || [])) {
    if (typeof relPath !== 'string' || !relPath || out.length >= 200) continue;
    const own = ownership.get(relPath);
    if (own ? (own.scope !== 'channel' && own.scope !== 'dm') : !anyOwner) continue;
    if (!anyOwner && (own.user_id === null ? !authorless : !owners.has(own.user_id))) continue;
    const ref = '/uploads/' + relPath;
    try {
      if (inMessages(ref) || inPolls.get(ref, before)) continue;
      if (usedOutsideMessages(relPath)) continue;
    } catch { continue; }
    out.push(relPath);
  }
  return out;
}

// Whether anything besides a message still shows an upload: a profile
// picture, banner or border, a persona, a bot's avatar, a role icon, a server
// setting such as the server icon, an emoji, a sound, a sticker, or a
// scheduled message not yet sent. releasableUploads asks this, and so does
// the cleanup after a bot deletes messages or someone replaces or removes a
// picture (relocateUnreferencedUploads in server.js), so a new place that
// can show a file is added here once. The function it returns takes a path
// inside uploads/.
function uploadUsedOutsideMessages(db) {
  const used = db.prepare(`
    SELECT 1 WHERE
         EXISTS(SELECT 1 FROM users WHERE instr(COALESCE(avatar, ''), @p) > 0 OR instr(COALESCE(border, ''), @p) > 0
                                       OR instr(COALESCE(banner, ''), @p) > 0)
      OR EXISTS(SELECT 1 FROM user_personas WHERE instr(COALESCE(avatar, ''), @p) > 0)
      OR EXISTS(SELECT 1 FROM webhooks WHERE instr(COALESCE(avatar_url, ''), @p) > 0)
      OR EXISTS(SELECT 1 FROM roles WHERE instr(COALESCE(icon, ''), @p) > 0)
      OR EXISTS(SELECT 1 FROM server_settings WHERE instr(COALESCE(value, ''), @p) > 0)
      OR EXISTS(SELECT 1 FROM custom_sounds WHERE filename = @f)
      OR EXISTS(SELECT 1 FROM custom_emojis WHERE filename = @f)
      OR EXISTS(SELECT 1 FROM stickers WHERE filename = @f)
      OR EXISTS(SELECT 1 FROM scheduled_messages WHERE instr(content, @p) > 0)
  `);
  return (relPath) => !!used.get({ p: '/uploads/' + relPath, f: relPath });
}

const { isSafeUploadRelPath } = require('../storage/paths');
const UPLOAD_PATH_RE = /\/uploads\/((?!(?:bot-audio|deleted-attachments|stickers)\/)(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+)/g;

// The files a poll names in its poll_data. create-poll keeps each option's
// picture there as an /uploads/ path, and the message text names none of
// them, so a delete reads them from here as well as from the text. They go
// through releasableUploads like any other file the message named, which
// also looks in every poll left, so a picture another poll shows stays.
function pollUploads(pollData) {
  const out = [];
  if (typeof pollData !== 'string') return out;
  UPLOAD_PATH_RE.lastIndex = 0;
  let m;
  while ((m = UPLOAD_PATH_RE.exec(pollData)) !== null) {
    if (isSafeUploadRelPath(m[1])) out.push(m[1]);
  }
  return out;
}

// The files the messages in these channels point at, kept per author, read
// before the rows go. A file only goes with its own uploader's messages
// (releasableUploads), so posting another member's avatar or emoji in a
// channel of your own and deleting it cannot take that file from everyone.
function channelUploadsByAuthor(db, channelIds) {
  const byAuthor = new Map();
  const marks = channelIds.map(() => '?').join(',');
  const msgs = db.prepare(`SELECT user_id, content, poll_data FROM messages WHERE channel_id IN (${marks})`).all(...channelIds);
  for (const row of msgs) {
    if (!Number.isInteger(row.user_id)) continue;
    const rels = pollUploads(row.poll_data);
    const text = row.content || '';
    UPLOAD_PATH_RE.lastIndex = 0;
    let m;
    while ((m = UPLOAD_PATH_RE.exec(text)) !== null) {
      if (isSafeUploadRelPath(m[1])) rels.push(m[1]);
    }
    if (!rels.length) continue;
    if (!byAuthor.has(row.user_id)) byAuthor.set(row.user_id, new Set());
    for (const rel of rels) byAuthor.get(row.user_id).add(rel);
  }
  return byAuthor;
}

// After the delete: move out the files nothing else points at anymore. The
// same file can be linked from more than one message (a copy pasted image
// URL), so a file still used elsewhere stays. Mirrors auto-cleanup (#5423).
// releasableUploads returns at most 200 files per call, so each author's
// files go 200 at a time. src/storage is loaded here rather than at the top
// because loading it creates the data folders (src/paths.js).
async function releaseChannelUploads(db, byAuthor, label) {
  for (const [authorId, rels] of byAuthor) {
    try {
      const storage = require('../storage');
      const files = [...rels];
      for (let i = 0; i < files.length; i += 200) {
        for (const rel of releasableUploads(db, files.slice(i, i + 200), [authorId])) await storage.softDelete(rel);
      }
    } catch (err) { console.warn(`${label} attachment cleanup failed:`, err.message); /* the files stay in uploads/; nothing is lost */ }
  }
}

function normalizeWordGroups(raw) {
  let groups;
  try { groups = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(groups) || groups.length > 50) return null;
  const clean = [];
  for (const g of groups) {
    if (!g || typeof g !== 'object') return null;
    const name = String(g.name || '').trim().slice(0, 40);
    const strikes = Math.min(100, Math.max(1, parseInt(g.strikes, 10) || 1));
    const words = [...new Set((Array.isArray(g.words) ? g.words : []).map(w => String(w || '').trim().replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean))].slice(0, 300);
    if (words.length) clean.push({ name: name || `group ${clean.length + 1}`, strikes, words });
  }
  return JSON.stringify(clean);
}
function validEscalation(raw) {
  try {
    const c = JSON.parse(raw);
    const num = (v, lo, hi) => Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi;
    return !!c && num(c.windowHours, 1, 8760) && num(c.muteMinutes, 1, 43200) && ['warnAt', 'muteAt', 'banAt'].every(k => num(c[k], 0, 1000))
      && !(c.muteAt && c.warnAt && Number(c.muteAt) < Number(c.warnAt)) && !(c.banAt && c.muteAt && Number(c.banAt) < Number(c.muteAt));
  } catch { return false; }
}
// New conversations (one to one or group) a member may start per hour. A new
// DM or group invite lands in other people's lists, so without a cap one
// account could reach every member of a server in minutes. Admins are not
// limited.
const NEW_DMS_PER_HOUR = 20;
const CHANNEL_NAME_RE = /^[\w\s\-!?.,'&+\p{L}\p{M}\p{Emoji_Presentation}\p{Extended_Pictographic}\p{Emoji}\uFE0F\u200D]+$/u;
// A role menu (self-assign roles): the message text it is posted with. Its
// emoji are checked in src/builtinEmojis.js.
function roleMenuContent(title, entries) {
  return [title ? `🎭 ${title}` : '🎭 Pick your roles', ...entries.map(e => `${e.emoji}  ${e.name}`)].join('\n');
}
module.exports = {
  editChannelCode,
  utcStamp, isString, isInt, sanitizeText, sanitizeSoundName, isValidUploadPath, normalizeDisplayName,
  sanitizeBorderTransform, parseBorderTransform, cleanHexColor, cleanProfileTheme, cleanProfileLinks, profileLinksFromRow, VALID_ROLE_PERMS, ADMIN_ONLY_PERMS, CHANNEL_NAME_RE, roleMenuContent,
  normalizeWordGroups, validEscalation, filterIdleOnline,
  replyAuthorUsername, toReplyContext, stripRoleMentions, GATED_ROLE_NAMES_SQL, releasableUploads, uploadUsedOutsideMessages, maskSpoilers,
  pollUploads, channelUploadsByAuthor, releaseChannelUploads,
  NEW_DMS_PER_HOUR,
};
