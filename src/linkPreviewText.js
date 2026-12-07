'use strict';

// Reading the text of a fetched page for a link preview card: the page's
// own encoding, its <meta> values, its <title> and its oEmbed link, with
// HTML entities decoded. Kept dependency-free: the page head is small and
// the handful of tags a card needs do not take an HTML parser.

// The named entities that turn up in titles and descriptions. Anything not
// listed is left as written.
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', bull: '\u2022', middot: '\u00b7',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', sbquo: '\u201a', bdquo: '\u201e',
  laquo: '\u00ab', raquo: '\u00bb', lsaquo: '\u2039', rsaquo: '\u203a',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0', times: '\u00d7', divide: '\u00f7',
  euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', sect: '\u00a7', para: '\u00b6',
  aacute: '\u00e1', eacute: '\u00e9', iacute: '\u00ed', oacute: '\u00f3', uacute: '\u00fa',
  agrave: '\u00e0', egrave: '\u00e8', ograve: '\u00f2', ugrave: '\u00f9',
  acirc: '\u00e2', ecirc: '\u00ea', ocirc: '\u00f4', auml: '\u00e4', ouml: '\u00f6', uuml: '\u00fc',
  ntilde: '\u00f1', ccedil: '\u00e7', szlig: '\u00df', aring: '\u00e5', oslash: '\u00f8', aelig: '\u00e6',
};

// One pass, so "&amp;lt;" comes out as "&lt;" and not "<". Numbers go
// through fromCodePoint, which emoji above U+FFFF need.
function decodeHtmlEntities(str) {
  if (!str) return str;
  return str.replace(/&(#\d{1,8}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (whole, ref) => {
    if (ref[0] !== '#') {
      return Object.hasOwn(NAMED, ref) ? NAMED[ref] : whole;
    }
    const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
    return valid ? String.fromCodePoint(code) : '\ufffd';
  });
}

// The page in the encoding it declares: the charset of the Content-Type
// header, else a <meta charset> in the first 1 KB, else UTF-8.
function decodePage(body, contentType) {
  const declared = String(contentType || '').match(/charset=["']?([\w-]{1,40})/i)
    || body.subarray(0, 1024).toString('latin1').match(/<meta[^>]{0,200}?charset=["']?([\w-]{1,40})/i);
  if (!declared) return body.toString('utf8');
  try {
    return new TextDecoder(declared[1]).decode(body);
  } catch (err) {
    // A charset name this Node does not know: UTF-8 is the best guess left.
    if (!(err instanceof RangeError)) console.warn('[link-preview] could not decode page:', err.message);
    return body.toString('utf8');
  }
}

// The attributes of each <name ...> tag in the page, in page order, keyed by
// attribute name in lower case. A quoted value runs to the quote it opened
// with, a > inside it included, but never past a <, so a stray quote costs
// only its own tag. Each tag is matched once and its attributes are read
// from the start of each name, so the time grows in step with the length of
// the page. Patterns that look for one attribute and then another go back
// over the same tags for every candidate: about a second per lookup on
// 256 KB of unclosed tags.
function tagAttributes(html, name) {
  const tags = html.matchAll(new RegExp(`<${name}\\b(?:[^<>"']|"[^"<]*"|'[^'<]*')*>`, 'gi'));
  return [...tags].map(([tag]) => {
    const attrs = {};
    for (const [, key, dq, sq] of tag.matchAll(/(?<![\w:-])([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[key.toLowerCase()] ??= dq ?? sq;
    }
    return attrs;
  });
}

// Every value of <meta property|name="..." content="...">, in page order,
// either attribute first. The value runs to the quote it opened with, so an
// apostrophe inside double quotes stays in. A value longer than 4000
// characters is left out, so no meta value can swell the preview that
// every viewer downloads.
function metaValues(html, property) {
  return tagAttributes(html, 'meta')
    .filter(a => (a.property?.toLowerCase() === property || a.name?.toLowerCase() === property) && a.content?.length <= 4000)
    .map(a => decodeHtmlEntities(a.content.trim()))
    .filter(Boolean);
}

function pageTitle(html) {
  const m = html.match(/<title[^>]{0,200}>([^<]{1,1000})<\/title>/i);
  return m ? decodeHtmlEntities(m[1].trim()) || null : null;
}

// The JSON oEmbed endpoint a page advertises in a
// <link type="application/json+oembed" href="...">, or null. An href longer
// than 2000 characters is passed over, which keeps the address the server
// goes on to fetch short.
function oembedHref(html) {
  const link = tagAttributes(html, 'link')
    .find(a => a.type?.toLowerCase() === 'application/json+oembed' && a.href && a.href.length <= 2000);
  return link ? decodeHtmlEntities(link.href) : null;
}

module.exports = { decodeHtmlEntities, decodePage, metaValues, oembedHref, pageTitle };
