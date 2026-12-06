// Clear URLs: takes tracking parameters out of the links in messages you send
// or edit. Only the query is touched, the rest of each link stays as typed,
// and nothing inside `code` changes.

// Removed on every site.
const EVERYWHERE = new Set([
  'fbclid', 'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'yclid', 'twclid', 'ttclid',
  'igshid', 'igsh', 'mc_cid', 'mc_eid', 'mkt_tok', 'li_fat_id', 'oly_anon_id', 'oly_enc_id',
  'vero_id', 'vero_conv', 'wickedid', 'rb_clickid', 's_cid', '_openstat', 'hsctatracking',
  'ref_src', 'ref_url', 'srsltid',
]);
const PREFIXES = ['utm_', 'pk_', 'mtm_', 'hsa_', '_hs', '__hs'];

// Removed only on these sites, where the name is known to be a tracker.
const BY_SITE = [
  { host: /(^|\.)(youtube\.com|youtu\.be|spotify\.com)$/, names: ['si', 'pp'] },
  { host: /(^|\.)(twitter\.com|x\.com)$/, names: ['s', 't'] },
  { host: /(^|\.)reddit\.com$/, names: ['share_id', 'rdt', 'ref', 'ref_source', 'ref_campaign'] },
  { host: /(^|\.)tiktok\.com$/, names: ['_r', '_t', 'is_from_webapp', 'sender_device', 'is_copy_url', 'web_id'] },
  { host: /(^|\.)instagram\.com$/, names: ['img_index'] },
  { host: /(^|\.)facebook\.com$/, names: ['mibextid', 'rdid'] },
  { host: /(^|\.)linkedin\.com$/, names: ['trk', 'trackingid', 'lipi', 'lici', 'trkinfo'] },
  { host: /(^|\.)amazon\.[a-z.]+$/, names: ['ref_', 'pf_rd_*', 'pd_rd_*', '_encoding', 'psc', 'crid', 'qid', 'sr', 'sprefix', 'dib', 'dib_tag', 'content-id'] },
];

const LINK = /\bhttps?:\/\/[^\s<>"'`]+/gi;
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

function matcher(names) {
  const exact = new Set();
  const prefixes = [];
  for (const raw of names) {
    const name = String(raw).trim().toLowerCase();
    if (!name) continue;
    if (name.endsWith('*')) { if (name.length > 1) prefixes.push(name.slice(0, -1)); }
    else exact.add(name);
  }
  return (key) => exact.has(key) || prefixes.some(prefix => key.startsWith(prefix));
}

const sites = BY_SITE.map(site => ({ host: site.host, match: matcher(site.names) }));

function decodeKey(part) {
  const key = part.split('=')[0].replace(/\+/g, ' ');
  try { return decodeURIComponent(key).toLowerCase(); } catch { return key.toLowerCase(); }
}

// One link, without its trailing punctuation.
export function cleanUrl(url, extra = () => false) {
  const q = url.indexOf('?');
  if (q < 0) return url;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return url; }
  const hashAt = url.indexOf('#', q);
  const query = url.slice(q + 1, hashAt < 0 ? undefined : hashAt);
  const parts = query.split('&').filter(Boolean);
  const site = sites.filter(entry => entry.host.test(host));
  const kept = parts.filter((part) => {
    const key = decodeKey(part);
    if (EVERYWHERE.has(key) || PREFIXES.some(prefix => key.startsWith(prefix))) return false;
    if (site.some(entry => entry.match(key))) return false;
    return !extra(key);
  });
  if (kept.length === parts.length) return url;
  return url.slice(0, q) + (kept.length ? `?${kept.join('&')}` : '') + (hashAt < 0 ? '' : url.slice(hashAt));
}

// Punctuation after a link belongs to the sentence, and a closing bracket
// only belongs to the link when the link opened one.
function splitTail(raw) {
  let url = raw;
  let tail = '';
  const count = (text, char) => text.split(char).length - 1;
  while (url) {
    const last = url[url.length - 1];
    const strayClose = (last === ')' && count(url, '(') < count(url, ')')) || (last === ']' && count(url, '[') < count(url, ']'));
    if (!/[.,!?;:*_~|>]/.test(last) && !strayClose) break;
    tail = last + tail;
    url = url.slice(0, -1);
  }
  return [url, tail];
}

export function cleanText(text, extra) {
  return String(text).split(CODE).map((segment, i) => (i % 2 ? segment : segment.replace(LINK, (raw) => {
    const [url, tail] = splitTail(raw);
    return cleanUrl(url, extra) + tail;
  }))).join('');
}

let extra = () => false;

export default {
  id: 'ClearURLs',
  settings: {
    extra: {
      type: 'string', label: 'Also remove these parameters', default: '', placeholder: 'campaign ref_*',
      description: 'Names separated by spaces or commas. End a name with * to match every name that starts that way.',
    },
  },
  start(ctx) { extra = matcher(ctx.settings.extra.split(/[\s,]+/)); },
  stop() { extra = () => false; },
  onSettingsChange(key, value) { if (key === 'extra') extra = matcher(String(value).split(/[\s,]+/)); },
  onBeforeSend(msg) { msg.content = cleanText(msg.content, extra); },
  onBeforeEdit(msg) { msg.content = cleanText(msg.content, extra); },
};
