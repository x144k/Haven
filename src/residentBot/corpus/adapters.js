'use strict';

// Parsers that cut one Markdown source into passages for the corpus index.
// Which parser reads a file, and with what options, comes from the private
// profile (profile.js adapterFor); nothing here knows a particular library.
//
// Any file may open with a header, which every parser reads the same way:
//
//   # Title
//   *An italic line: source, translator, licence.*
//
// Parsers:
//   scripture-book    one book of one translation: "## Chapter N", then
//                     verses as "**N** text"
//   verse-notes       one writer's notes on one book in the same layout,
//                     with "**N**" or "**N-M**" opening each note
//   verse-commentary  excerpts filed under verse headings ("### 14:28" or
//                     "### 14:27-28"), each opening with a line
//                     "**Author** (year) · *Work* · [tag; tag]"
//   sectioned         notes and essays cut at their headings, one passage per
//                     section
//   prose             books and articles cut into runs of paragraphs, keeping
//                     the page from "[p. N]" markers and the headings above
//   transcript        timed lines "[mm:ss] words" gathered into passages
//
// Options any rule may set:
//   dropLines     regexes; matching lines are removed before parsing
//   redact        regexes; matches are replaced by redactWith (default "[…]")
//   dropSections  heading prefixes; the section and everything under it go
//   sectionKinds  { "heading prefix": "kind" } marks sections that are not
//                 answers (a list of weak arguments to avoid, say)
//   startAt       regex; body lines before the first match are left out
//   stopAt        regex; the first matching line and all after it are left
//                 out (an index or a publisher's back pages)
//   maxChars      longest passage before it is split at paragraphs (2400)
//
// A parser returns { header, passages, warnings, book?, translation? }. A passage is
// the row shape store.js takes: kind, text, and whatever of book, chapter,
// verse, verse_end, heading, locator, author, year, work, tags, class,
// rights, part and refs it knows.

const path = require('path');
const { bookId, parseReferences } = require('./refs');

// Raise when a change to any parser alters the passages it makes, so the
// next ingest reads every file again.
const PARSER_VERSION = 1;
const DEFAULT_MAX = 2400;
const MAX_REFS = 60;

// One form for every file: no byte-order mark, NFC, LF line ends, no soft
// hyphens, and no control characters left over from print or OCR (U+0002
// marks a break inside a word in some scans, so the word is joined).
function lines(text) {
  return String(text).replace(/^\uFEFF/, '').normalize('NFC').replace(/\r\n?/g, '\n')
    .replace(/[\u00AD\u0002]/g, '').replace(/\t/g, ' ')
    .replace(/[\u0000-\u0001\u0003-\u0008\u000B-\u001F\u007F-\u009F]/g, '')
    .split('\n');
}

// An ATX heading "## Title ##" as { level, title }, or null. Read by hand
// rather than with one regex, whose backtracking takes seconds once a
// heading line holds a few thousand spaces, and far longer past that.
function atxHeading(line) {
  let k = 0;
  while (line[k] === '#') k++;
  if (k < 1 || k > 6) return null;
  let a = k;
  while (a < line.length && /\s/.test(line[a])) a++;
  if (a === k) return null;
  if (a === line.length) {
    // Nothing but spaces after the #s: the title is the last of them.
    for (let p = line.length - 1; p > k; p--) if (!/[\u2028\u2029]/.test(line[p])) return { level: k, title: line[p] };
    return null;
  }
  // Closing #s and the spaces around them leave the title.
  let e = line.length;
  while (e > a && /\s/.test(line[e - 1])) e--;
  while (e > a && line[e - 1] === '#') e--;
  while (e > a && /\s/.test(line[e - 1])) e--;
  const title = line.slice(a, Math.max(e, a + 1));
  return /[\u2028\u2029]/.test(title) ? null : { level: k, title };
}

// The texts of a paragraph made only of whole italic spans ("*a*" or
// "*a* _b_"), or null. A span opens on a delimiter with no space after it
// (so "* point" is a bullet) and closes on one with no space before it and
// a space or the end after it (so "*Grace* is" ends its span at "Grace").
function italicSpans(text) {
  const out = [];
  let s = text;
  while (s) {
    const d = s[0];
    if ((d !== '*' && d !== '_') || !s[1] || s[1] === d || /\s/.test(s[1])) return null;
    const close = new RegExp(`(?<=\\S)\\${d}(?=\\s|$)`).exec(s.slice(1));
    if (!close) return null;
    out.push(s.slice(1, close.index + 1).trim());
    s = s.slice(close.index + 2).trim();
  }
  return out.length ? out : null;
}

// A span that closes before a lowercase word: the sentence runs on.
const RUNS_ON = { '*': /(?<=\S)\*(?=\s+\p{Ll})/u, _: /(?<=\S)_(?=\s+\p{Ll})/u };

// The source text of an italic paragraph: its spans' texts, or, when other
// text sits between spans ("*By A. Writer* — *public domain*"), all but the
// outer delimiters.
const sourceText = (para) => {
  const spans = italicSpans(para);
  return spans ? spans.join(' ') : para.slice(1, -1).trim();
};

// Title and italic source line. start is the index of the first body line.
// Front matter ("---" ... "---") and an HTML comment before the title are
// passed over; the comment is kept as the source line when there is no
// italic one. The italic line may be "*...*" or "_..._", may be quoted
// ("> *...*"), may run over several lines, and may come in several
// paragraphs right after the title. A paragraph runs to a blank line, a
// "---" rule or a line that starts a block of its own (a heading, a
// "[p. 1]" marker or a "[00:01]" time), and is a source line when it starts
// and ends with the delimiter. Failing that, its first line alone is one
// when it starts and ends with the delimiter and no delimiter in it closes
// before a lowercase word ("*Grace* is the theme ... *charis*" is body
// text, and so is a line whose sentence runs on in lowercase below it); the
// lines after it stay in the body. A bullet or a bold line is never one.
function readHeader(ls) {
  let i = 0;
  const skipBlank = () => { while (i < ls.length && !ls[i].trim()) i++; };
  skipBlank();
  if (ls[i] && ls[i].trim() === '---') {
    const end = ls.findIndex((l, j) => j > i && l.trim() === '---');
    if (end !== -1 && end - i < 60) i = end + 1;
  }
  skipBlank();
  let comment = null;
  if (ls[i] && ls[i].trim().startsWith('<!--')) {
    const buf = [];
    for (let j = i; j < ls.length && j - i < 40; j++) {
      buf.push(ls[j]);
      if (ls[j].includes('-->')) { i = j + 1; comment = buf.join(' ').replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim(); break; }
    }
  }
  skipBlank();
  let title = null;
  const h = atxHeading(ls[i] || '');
  if (h && h.level === 1) { title = h.title; i++; }
  skipBlank();
  const italic = [];
  const quoteless = l => l.replace(/^>\s*/, '').trim();
  // A line that ends the run: blank, a rule, a heading, a page or time mark.
  const stops = l => !l.trim() || l.trim() === '---' || !!atxHeading(l) || /^\[(?:p\.\s*\S+|\d{1,3}:\d{2}(?::\d{2})?)\]/.test(l.trim());
  for (;;) {
    const first = quoteless(ls[i] || '');
    const d = first[0];
    // A bullet ("* point") or bold ("**1**") is never a source line.
    if ((d !== '*' && d !== '_') || !first[1] || first[1] === d || /\s/.test(first[1])) break;
    // The source line runs to the first line that closes the italic, at
    // most 11 lines on; what follows directly under it is body text.
    let k = i;
    while (k < ls.length && k - i < 11 && !quoteless(ls[k]).endsWith(d) && !stops(ls[k + 1] || '')) k++;
    const run = ls.slice(i, k + 1).map(quoteless);
    const text = run.join(' ');
    const next = ls[k + 1] || '';
    // "*Grace* is the theme": a span that closes before a lowercase word is
    // the start of the body, not a source line.
    if (text.length < 3 || !text.endsWith(d) || RUNS_ON[d].test(`${text} ${next.trim().slice(0, 1)}`)) break;
    italic.push(sourceText(text));
    i = k + 1;
    if (next.trim()) break;
    skipBlank();
  }
  return { title, sourceLine: italic.length ? italic.join(' ') : comment, start: i };
}

const compiled = new WeakMap();
// The rule's regex options, compiled once per rule.
function patterns(rule) {
  if (compiled.has(rule)) return compiled.get(rule);
  const make = (list, what, flags) => (list || []).map((src) => {
    try { return new RegExp(src, flags); } catch (err) { throw new Error(`${what} "${src}" in the rule for "${rule.match}": ${err.message}`); }
  });
  const one = (src, what) => (src ? make([src], what, 'u')[0] : null);
  const out = {
    startAt: one(rule.startAt, 'startAt'),
    stopAt: one(rule.stopAt, 'stopAt'),
    dropLines: make(rule.dropLines, 'dropLines', 'u'),
    redact: make(rule.redact, 'redact', 'gu'),
    dropSections: (rule.dropSections || []).map(s => s.toLowerCase()),
    sectionKinds: Object.entries(rule.sectionKinds || {}).map(([p, k]) => [p.toLowerCase(), k]),
  };
  compiled.set(rule, out);
  return out;
}

// Body lines from startAt to stopAt, after dropLines and redact. The
// array's nums holds each kept line's index in ls, so a warning can cite
// the line of the file.
function cleanLines(ls, rule) {
  const { startAt, stopAt, dropLines, redact } = patterns(rule);
  const sub = rule.redactWith ?? '[…]';
  let from = 0;
  let to = ls.length;
  if (startAt) { const k = ls.findIndex(l => startAt.test(l)); if (k !== -1) from = k; }
  if (stopAt) { const k = ls.findIndex((l, j) => j >= from && stopAt.test(l)); if (k !== -1) to = k; }
  const out = [];
  out.nums = [];
  for (let j = from; j < to; j++) {
    if (dropLines.some(re => re.test(ls[j]))) continue;
    let l = ls[j];
    for (const re of redact) l = l.replace(re, sub);
    out.push(l);
    out.nums.push(j);
  }
  return out;
}

const headingTitle = (t) => t.replace(/^(?:\d+[a-z]?(?:\.\d+[a-z]?)*\.?|Pillar \d+:)\s*/i, '').toLowerCase();
const startsWithAny = (title, prefixes) => {
  const t = title.toLowerCase();
  const bare = headingTitle(title);
  return prefixes.find(p => t.startsWith(p) || bare.startsWith(p));
};

// Split text into pieces of at most max characters: at blank lines first,
// then at sentence ends, then at spaces.
function chunk(text, max = DEFAULT_MAX) {
  // Below 1 the cutting loop below never ends.
  if (!(max >= 1)) throw new Error(`maxChars must be at least 1, not ${max}`);
  const out = [];
  let cur = '';
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; };
  const add = (piece, sep) => {
    if (cur && cur.length + sep.length + piece.length > max) push();
    cur = cur ? cur + sep + piece : piece;
  };
  for (const para of text.split(/\n\s*\n/)) {
    if (para.length <= max) { add(para, '\n\n'); continue; }
    push();
    for (const sentence of para.split(/(?<=[.!?;:»”"’)])\s+(?=\S)/u)) {
      if (sentence.length <= max) { add(sentence, ' '); continue; }
      push();
      let rest = sentence;
      while (rest.length > max) {
        let cut = rest.lastIndexOf(' ', max);
        if (cut < max / 2) cut = max;
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
      cur = rest;
    }
    push();
  }
  push();
  return out;
}

// The Scripture references a passage cites, one entry per verse or chapter.
// A passage that is mostly references (a book's index of texts, a footnote
// listing twenty verses) records none, so a lookup by verse finds writing
// about the verse rather than lists that mention it. A reference that
// crosses chapters ("Matt 26:36-27:1", "John 14-16") also has chapterEnd,
// the chapter its verseEnd is in. A hard-wrapped line is joined to the one
// above before reading ("see 1" / "John 3:16" is 1 John), but a blank line
// or a list item still breaks, so "1. Mark" / "2. Luke" is not Mark 2.
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
function unwrap(text) {
  const ls = String(text).split('\n');
  const joins = k => k < ls.length && !!ls[k].trim() && !!ls[k - 1].trim() && !LIST_ITEM.test(ls[k]);
  return ls.map((l, k) => {
    const line = joins(k + 1) ? l.trimEnd() : l;
    if (k === 0) return line;
    return joins(k) ? ` ${line.trimStart()}` : `\n${line}`;
  }).join('');
}

function citedRefs(raw) {
  const seen = new Set();
  const out = [];
  const text = unwrap(raw);
  const found = parseReferences(text);
  if (found.length >= 8) {
    const covered = found.reduce((sum, r) => sum + r.text.length, 0);
    if (covered > text.length * 0.25) return [];
  }
  for (const r of found) {
    const k = `${r.book} ${r.chapter}:${r.verse}-${r.chapterEnd ?? r.chapter}:${r.verseEnd}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const ref = { book: r.book, chapter: r.chapter, verse: r.verse, verseEnd: r.verseEnd };
    if (r.chapterEnd) ref.chapterEnd = r.chapterEnd;
    out.push(ref);
    if (out.length >= MAX_REFS) break;
  }
  return out;
}

// The book a file holds: the rule's "book", else the whole file name, else
// the title. Last, a name with extra words after the book
// ("1_Kingdoms_1_Samuel", "Daniel_Theodotion") is tried with words dropped
// from the end; that is a guess ("Mark_Writer_Romans" gives Mark), so it
// adds a warning naming the book chosen.
function bookFor(rel, header, rule, warnings) {
  if (rule.book) return bookId(rule.book) || rule.book;
  const name = path.basename(rel);
  const words = name.replace(/\.[^.]+$/, '').split(/[_\s]+/);
  const whole = bookId(words.join(' '));
  if (whole) return whole;
  const titled = header.title && bookId(header.title.replace(/[:(].*$/, '').trim());
  if (titled) return titled;
  for (let n = words.length - 1; n > 0; n--) {
    const id = bookId(words.slice(0, n).join(' '));
    if (id) {
      warnings.push(`book ${id} read from the start of "${name}"; set "book" in its rule if that is wrong`);
      return id;
    }
  }
  return null;
}

// ── scripture-book ────────────────────────────────────────────────────────
// Verses may sit one to a line or several to a paragraph. Text after a
// verse with no marker of its own continues it. Also understood:
//   "## Chapter ?"            an empty stub, skipped
//   "*Textual notes:*"        notes "- 1:10 — text" or "- 1:10-11 — text"
//                             to the next chapter, kept as passages of kind
//                             "note"
//   "*A psalm of ...*"        text before verse 1, over one line or several:
//                             one passage of kind "title", verse 0, split
//                             in parts past maxChars
//   "*A New Section*"         a short italic line (60 characters at most)
//                             followed by a verse marker, a heading, a
//                             subscription or the end of the file (past
//                             any more such lines): a section label, left
//                             out; any other italic
//                             line or paragraph, and a pause word ("*Selah.*")
//                             wherever it sits, is text of the verse or note
//                             above it
//   "*Subscription:* ..."     kind "subscription"
//   "**21** -" or "**21** *(verse absent in this edition)*"
//                             an absent verse: no passage; a bare "**21**"
//                             takes the text on the lines below it, and is
//                             absent only when none comes before the next
//                             marker
// A verse number that repeats or goes back inside a chapter is a lettered
// verse whose letter was lost: it keeps its number, and its locator gets the
// letter back ("35a").
// Rule options:
//   unmarkedStart  "title" (default) or "verse1": what unmarked text at the
//                  start of a chapter is, where a translation lost its first
//                  marker
const ABSENT = /^(?:-|\*\(verse absent[^)]*\)\*)$/i;
const VERSE_MARK = /^\*\*\d+(?:\s*[-–]\s*\d+)?\*\*/;
// A Psalm's pause word, which belongs to the verse it ends.
const PAUSE = /^(?:Selah|Pause|Diapsalma)\.?$/i;

function scriptureBook(text, { rel, rule }) {
  const all = lines(text);
  const header = readHeader(all);
  const warnings = [];
  const book = bookFor(rel, header, rule, warnings);
  if (!book) return { header, passages: [], warnings: [`no book matches "${path.basename(rel)}"; set "book" in its rule`] };
  const verse1 = rule.unmarkedStart === 'verse1';
  const passages = [];
  let chapter = null;
  let stub = false;
  let notes = false;
  let cur = null;
  let last = 0;
  let letters = new Map();
  let unmarked = 0;
  let lettered = 0;
  const newVerse = (n, t, end = null) => {
    let locator = null;
    if (n <= last) {
      const k = (letters.get(n) || 0) + 1;
      letters.set(n, k);
      locator = `${n}${String.fromCharCode(96 + Math.min(k, 26))}`;
      lettered++;
    } else {
      last = n;
    }
    if (ABSENT.test(t)) { cur = null; return; }
    cur = { kind: 'verse', book, chapter, verse: n, verse_end: end && end > n ? end : n, locator, text: t };
    passages.push(cur);
  };
  // Text before verse 1 is the chapter's title, one passage however many
  // lines it runs over; an italic title wrapped over lines loses its *s.
  // open says the title so far is "*..." with no closing * yet, so only the
  // new piece is looked at and a long title is built in linear time.
  let open = false;
  const addTitle = (t, sep) => {
    const prev = passages[passages.length - 1];
    if (!prev || prev.kind !== 'title' || prev.chapter !== chapter) {
      passages.push({ kind: 'title', book, chapter, verse: 0, verse_end: 0, text: t });
      open = /^\*[^*]*$/.test(t);
      return;
    }
    prev.text += `${sep}${t}`;
    if (!open || !t.includes('*')) return;
    open = false;
    if (t.indexOf('*') === t.length - 1) prev.text = prev.text.slice(1, -1).trim();
  };
  // Notes (verse-notes) keep their paragraphs; a verse that runs over a
  // blank line is one verse.
  const paraSep = rule.keepParagraphs ? '\n\n' : ' ';
  let blank = false;
  const body = cleanLines(all.slice(header.start), rule);
  const lineNo = n => header.start + body.nums[n] + 1;
  // Whether a short italic line at n is a section label: the lines with
  // text after it, past at most four more such labels ("*PART TWO*" then
  // "*The Return*"), reach a verse marker, a heading, a subscription, the
  // textual notes or the end of the file.
  const isLabel = t => t.length <= 60 && /^\*[^*]+\*$/.test(t) && !PAUSE.test(t.slice(1, -1).trim());
  const labelNext = (n) => {
    let k = n;
    for (let hops = 0; hops < 5; hops++) {
      k++;
      while (k < body.length && !body[k].trim()) k++;
      if (k >= body.length) return true;
      const t = body[k].trim();
      if (VERSE_MARK.test(t) || /^#/.test(t) || /^\*(?:Subscription|Textual notes):\*/i.test(t)) return true;
      if (!isLabel(t)) return false;
    }
    return false;
  };
  body.forEach((line, n) => {
    const t = line.trim();
    if (!t) { blank = true; return; }
    const sep = blank ? paraSep : ' ';
    blank = false;
    let m;
    if ((m = /^#{2,3}\s+(?:Chapter|Psalm)\s+(\d+|\?)\s*$/i.exec(t))) {
      stub = m[1] === '?';
      chapter = stub ? null : parseInt(m[1], 10);
      notes = false; cur = null; last = 0; letters = new Map();
      return;
    }
    if (stub) return;
    if (/^#/.test(t)) { cur = null; return; }
    if (chapter === null) { warnings.push(`line ${lineNo(n)}: text before any chapter heading`); return; }
    if (/^\*Textual notes:\*$/i.test(t)) { notes = true; cur = null; return; }
    if (notes) {
      if ((m = /^-\s+(\d+):(\d+)([a-z]?)(?:[-–](\d+)([a-z]?))?\s+[—–-]\s+(.+)$/.exec(t))) {
        const v = parseInt(m[2], 10);
        const end = m[4] ? parseInt(m[4], 10) : v;
        const locator = `${m[1]}:${m[2]}${m[3]}${m[4] ? `-${m[4]}${m[5]}` : ''}`;
        passages.push({ kind: 'note', book, chapter: parseInt(m[1], 10), verse: v, verse_end: end > v ? end : v, locator, text: m[6] });
      } else if (passages.length && passages[passages.length - 1].kind === 'note') {
        passages[passages.length - 1].text += ` ${t}`;
      }
      return;
    }
    if ((m = /^\*Subscription:\*\s*(.+)$/i.exec(t))) { passages.push({ kind: 'subscription', book, chapter, text: m[1] }); cur = null; return; }
    if ((m = /^\*([^*]+)\*$/.exec(t))) {
      if (!cur && last === 0) { addTitle(m[1].trim(), sep); return; }
      // A short italic line just before a verse marker is a section label;
      // a pause word, and any other italic line, is text of the verse above.
      if (isLabel(t) && labelNext(n)) { cur = null; return; }
    }
    const parts = t.split(/\*\*(\d+)(?:\s*[-–]\s*(\d+))?\*\*/);
    const pre = parts[0].trim();
    if (pre) {
      if (cur) cur.text = cur.text ? `${cur.text}${sep}${pre}` : pre;
      else if (last === 0 && verse1) { unmarked++; newVerse(1, pre, null); }
      else if (last === 0) addTitle(pre, sep);
      else { unmarked++; warnings.push(`line ${lineNo(n)}: unmarked text after an absent verse`); }
    }
    for (let i = 1; i < parts.length; i += 3) newVerse(parseInt(parts[i], 10), (parts[i + 2] || '').trim(), parts[i + 1] ? parseInt(parts[i + 1], 10) : null);
  });
  // A bare marker that no text followed is an absent verse. A title past
  // maxChars (a chapter whose markers were not read is all title) is split.
  const max = rule.maxChars || DEFAULT_MAX;
  const kept = [];
  for (const p of passages) {
    if (p.kind === 'verse' && !p.text) continue;
    if (p.kind !== 'title' || p.text.length <= max) { kept.push(p); continue; }
    const pieces = chunk(p.text, max);
    pieces.forEach((piece, i) => kept.push({ ...p, part: pieces.length > 1 ? i + 1 : null, text: piece }));
  }
  if (unmarked && verse1) warnings.push(`${unmarked} chapter(s) began with unmarked text, read as verse 1`);
  if (lettered) warnings.push(`${lettered} repeated verse number(s) read as lettered verses`);
  if (!kept.some(p => p.kind === 'verse')) warnings.push('no verses found');
  return { header, passages: kept, warnings, book, translation: rule.translation || null };
}

// ── verse-notes ───────────────────────────────────────────────────────────
// A commentary laid out like a Scripture book: each "**N**" or "**N-M**"
// opens a note on those verses, which may run to many paragraphs. Notes
// become excerpts (split past maxChars), and text before a chapter's first
// note becomes an "intro" passage.
// Rule options:
//   author, work  who wrote it and what it is called (work defaults to the
//                 file's title)
//   rangeToNext   true: a note covers the verses up to the next note, for
//                 commentaries that mark only where a note starts
function verseNotes(text, ctx) {
  const { rule } = ctx;
  const r = scriptureBook(text, { ...ctx, rule: { ...rule, keepParagraphs: true } });
  if (!r.book) return r;
  const max = rule.maxChars || DEFAULT_MAX;
  const work = rule.work || (r.header.title || null);
  const notes = r.passages.filter(p => p.kind === 'verse');
  if (rule.rangeToNext) {
    notes.forEach((p, i) => {
      const next = notes[i + 1];
      if (next && next.chapter === p.chapter && next.verse - 1 > p.verse_end) p.verse_end = next.verse - 1;
    });
  }
  const passages = [];
  for (const p of r.passages) {
    // A title comes already split at maxChars.
    if (p.kind === 'title') {
      passages.push({
        kind: 'intro', book: p.book, chapter: p.chapter, verse: 0, verse_end: 0,
        author: rule.author || null, work, part: p.part || null, text: p.text,
      });
      continue;
    }
    if (p.kind !== 'verse') { passages.push(p); continue; }
    const pieces = chunk(p.text, max);
    pieces.forEach((piece, i) => passages.push({
      kind: 'excerpt', book: p.book, chapter: p.chapter, verse: p.verse, verse_end: p.verse_end,
      heading: `${p.chapter}:${p.verse}${p.verse_end !== p.verse ? `-${p.verse_end}` : ''}`,
      author: rule.author || null, work, part: pieces.length > 1 ? i + 1 : null, text: piece,
    }));
  }
  const warnings = r.warnings.map(w => w.replace('no verses found', 'no notes found'));
  return { header: r.header, passages, warnings, book: r.book };
}

// ── verse-commentary ──────────────────────────────────────────────────────
// An excerpt header is a bold name with a year, a work or tags after it.
// The year may be "(250)", "(c. 250)", "(ca. 250)", "(250?)" or "(250-300)",
// and the parts may be set off by " · ", or by "," right after the year. A
// bold line with none of these ("**Objection.**") is text of the excerpt
// it sits in; one that does not end a sentence ("**Bob Writer**") is
// also reported, since it may be a header missing its year. A "###"
// heading that is not a verse ("### 7:53-8:11", "### 14:28 (title)") is
// reported, and the excerpts under it are left out rather than filed under
// the verse before.
// Rule options:
//   tagJoin      prefixes of tag fragments that belong to the tag before
//                them (a fragment like "quote the printed wording" after "; ")
//   tagClasses   { "witness": ["tag prefix", ...] }: the class of an excerpt
//                whose tags start with one of the prefixes
//   studyAuthors authors whose excerpts may be quoted only briefly
// A comma counts as a separator only right after the year's ")", so a
// bold word with a gloss in the text ("**Grace**, *favour*") is no header.
const EXCERPT_RE = /^\*\*(?<author>[^*]+?)\*\*(?:\s*\((?:ca?\.\s*)?(?<year>-?\d+)(?:\?|\s*[-–]\s*\d+)?\))?(?:\s*(?:·|(?<=\)\s*),)\s*\*(?<work>.+?)\*{1,2})?(?:\s*(?:·|(?<=\)\s*),)\s*\[(?<tags>[^\]]+)\])?\s*$/u;
// A line shaped like a header that EXCERPT_RE still does not read.
const HEADER_LIKE = /^\*\*[^*]+\*\*\s*[(·]/u;
// A whole line in bold that does not end a sentence, which may be an
// author's name standing alone as a header.
const BOLD_LINE = /^\*\*[^*]*[^*.:;?!\s]\*\*$/u;

function splitTags(raw, join) {
  const out = [];
  for (const piece of raw.split(/;\s+/).map(s => s.trim()).filter(Boolean)) {
    if (out.length && join.some(p => piece.startsWith(p))) out[out.length - 1] += `; ${piece}`;
    else out.push(piece);
  }
  return out;
}

function verseCommentary(text, { rel, rule }) {
  const all = lines(text);
  const header = readHeader(all);
  const warnings = [];
  const book = bookFor(rel, header, rule, warnings);
  if (!book) return { header, passages: [], warnings: [`no book matches "${path.basename(rel)}"; set "book" in its rule`] };
  const join = rule.tagJoin || [];
  const tagClasses = Object.entries(rule.tagClasses || {});
  const study = new Set(rule.studyAuthors || []);
  const max = rule.maxChars || DEFAULT_MAX;
  const passages = [];
  let chapter = null;
  let ref = null;
  let ex = null;
  const flush = () => {
    if (!ex) return;
    const body = ex.body.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!body) warnings.push(`line ${ex.line}: excerpt by ${ex.author} has no text`);
    const pieces = body ? chunk(body, max) : [];
    pieces.forEach((piece, i) => passages.push({
      kind: 'excerpt', book, chapter: ref.chapter, verse: ref.verse, verse_end: ref.verseEnd,
      heading: `${ref.chapter}:${ref.verse}${ref.verseEnd !== ref.verse ? `-${ref.verseEnd}` : ''}`,
      author: ex.author, year: ex.year, work: ex.work, tags: ex.tags, class: ex.cls, rights: ex.rights,
      part: pieces.length > 1 ? i + 1 : null, text: piece,
    }));
    ex = null;
  };
  const body = cleanLines(all.slice(header.start), rule);
  body.forEach((line, n) => {
    const lineNo = header.start + body.nums[n] + 1;
    let m;
    if ((m = /^##\s+Chapter\s+(\d+)\s*$/i.exec(line))) { flush(); chapter = parseInt(m[1], 10); ref = null; return; }
    if ((m = /^###\s+(\d+):(\d+)[a-z]?(?:\s*[-–]\s*(\d+)[a-z]?)?\s*$/.exec(line))) {
      flush();
      const c = parseInt(m[1], 10);
      if (chapter !== null && c !== chapter) warnings.push(`line ${lineNo}: verse heading ${m[1]}:${m[2]} under chapter ${chapter}`);
      ref = { chapter: c, verse: parseInt(m[2], 10), verseEnd: m[3] ? parseInt(m[3], 10) : parseInt(m[2], 10) };
      return;
    }
    if (/^###\s/.test(line)) { flush(); ref = null; warnings.push(`line ${lineNo}: verse heading not understood: ${line.trim()}`); return; }
    if (/^#/.test(line)) { flush(); return; }
    if (/^\*\*/.test(line) && (m = EXCERPT_RE.exec(line)) && (m.groups.year || m.groups.work || m.groups.tags)) {
      flush();
      if (!ref) { warnings.push(`line ${lineNo}: excerpt before any verse heading`); return; }
      const tags = m.groups.tags ? splitTags(m.groups.tags, join) : [];
      const hit = tagClasses.find(([, prefixes]) => tags.some(t => prefixes.some(p => t.startsWith(p))));
      const author = m.groups.author.trim();
      ex = {
        line: lineNo, author, year: m.groups.year ? parseInt(m.groups.year, 10) : null,
        work: m.groups.work ? m.groups.work.replace(/\*+$/, '').trim() : null,
        tags, cls: hit ? hit[0] : null, rights: study.has(author) ? 'study' : null, body: [],
      };
      return;
    }
    if (HEADER_LIKE.test(line)) warnings.push(`line ${lineNo}: excerpt header not understood: ${line.trim()}`);
    if (ex) {
      if (BOLD_LINE.test(line.trim())) warnings.push(`line ${lineNo}: bold line read as text; is it an excerpt header?`);
      ex.body.push(line);
    }
    else if (line.trim()) warnings.push(`line ${lineNo}: text outside any excerpt`);
  });
  flush();
  if (!passages.length) warnings.push('no excerpts found');
  return { header, passages, warnings, book };
}

// ── sectioned ─────────────────────────────────────────────────────────────
// Rule options: levels (heading levels that start a section, default
// [2, 3]); kind (what to call a passage, default "section"; "entry" suits a
// lexicon with one heading per word).
function sectioned(text, { rule }) {
  const all = lines(text);
  const header = readHeader(all);
  const { dropSections, sectionKinds } = patterns(rule);
  const levels = new Set(rule.levels || [2, 3]);
  const max = rule.maxChars || DEFAULT_MAX;
  const passages = [];
  const trail = [];
  // The kind of each section in trail, so a section takes its parent's.
  const kinds = [];
  let dropping = 0;
  const base = rule.kind || 'section';
  let kind = base;
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    buf = [];
    if (!body) return;
    const heading = trail.filter(Boolean).join(' › ') || header.title || null;
    const pieces = chunkBullets(body, max);
    pieces.forEach((piece, i) => passages.push({ kind, heading, part: pieces.length > 1 ? i + 1 : null, text: piece, refs: citedRefs(piece) }));
  };
  for (const line of cleanLines(all.slice(header.start), rule)) {
    const h = atxHeading(line);
    if (h) {
      const { level, title } = h;
      if (dropping && level <= dropping) dropping = 0;
      if (dropping) continue;
      if (levels.has(level) || level < Math.min(...levels)) {
        flush();
        trail.length = Math.max(level - 1, 0);
        kinds.length = trail.length;
        trail[level - 1] = title;
        if (startsWithAny(title, dropSections)) { dropping = level; continue; }
        const k = sectionKinds.find(([p]) => startsWithAny(title, [p]));
        // A section's kind is its own mark, or the mark of the section above.
        const parent = kinds.filter(Boolean).at(-1);
        kind = k ? k[1] : (level > Math.min(...levels) && parent ? parent : base);
        kinds[level - 1] = kind;
        continue;
      }
    }
    if (!dropping) buf.push(line);
  }
  flush();
  return { header, passages, warnings: passages.length ? [] : ['no text found'] };
}

// Like chunk(), but a long list is cut between top-level bullets, so an
// indented line stays with the bullet above it.
function chunkBullets(text, max) {
  if (text.length <= max) return [text];
  const blocks = [];
  for (const line of text.split('\n')) {
    if (!blocks.length || /^(?:[-*+]|\d+\.)\s/.test(line) || (!line.trim() && !/^\s/.test(line))) blocks.push(line);
    else blocks[blocks.length - 1] += `\n${line}`;
  }
  return chunk(blocks.map(b => b.trim()).filter(Boolean).join('\n\n'), max);
}

// ── prose ─────────────────────────────────────────────────────────────────
// Hard-wrapped lines are joined, and a word broken at a line end
// ("stand-" / "ing") is mended unless dehyphenate is false.
// Rule options:
//   pagePattern  regex with one group for the page, default "[p. N]"
//   breakLevel   headings at or above this level end a passage (default 3)
//   pageDebris   true: drop a printed page number on the line before a page
//                marker, and on the line after it a page number, a numbered
//                running head ("25 The Title", "The Title 25") whose title
//                comes right after a marker twice or more, or any line that
//                comes right after a marker three times or more; a line that
//                opens with a division word and its number ("CHAPTER 3",
//                "Sermon XII. On Grace") is a heading and stays, but only its
//                first copy when it comes after markers three times or more
//   dehyphenate  false keeps line-end hyphens as they are
//   minChars     a passage shorter than this (a lone title or contents line,
//                default 60) is carried into the next passage of the file
//                rather than standing alone
const PAGE_NUMBER = /^(?:\d{1,4}|(?=[ivxlcdm])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3}))$/i;
const RUNNING_HEAD = /^(?:\d{1,4}\s+\S.{0,70}|\S.{0,70}\s+\d{1,4})$/;
// A heading that opens a division of a book, which a new page often starts
// with, so it comes right after markers again and again: a division word
// and its number ("CHAPTER 3", "Book XII", "Part One"). "Book of Hours 25"
// is a running head, not a division.
const DIVISION = new RegExp(
  '^(?:chapter|book|part|section|canto|letter|sermon|homily|lecture|discourse|oration|psalm|article|question|epistle|appendix)' +
  '\\s+(?:\\d{1,4}|[ivxlcdm]{1,8}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|' +
  'first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|the\\s+(?:first|second|third|last))(?![\\p{L}\\d])',
  'iu',
);

// Indexes of the page-number and running-head lines around whole-line page
// markers.
function pageDebris(ls, markerRe) {
  const drop = new Set();
  const near = (from, step) => {
    for (let j = from; j >= 0 && j < ls.length; j += step) if (ls[j].trim()) return j;
    return -1;
  };
  const afters = [];
  const seen = new Map();
  // A numbered line goes only when its text without the number comes after
  // markers twice or more ("12 The Title", "The Title 15"), so a body line
  // that ends in a year, or a single "Chapter 3", stays.
  const title = t => (RUNNING_HEAD.test(t) ? t.replace(/^\d{1,4}\s+|\s+\d{1,4}$/g, '').toLowerCase() : null);
  const titles = new Map();
  ls.forEach((l, i) => {
    if (!markerRe.test(l.trim())) return;
    const before = near(i - 1, -1);
    if (before !== -1 && PAGE_NUMBER.test(ls[before].trim())) drop.add(before);
    const after = near(i + 1, 1);
    if (after === -1) return;
    const t = ls[after].trim();
    if (PAGE_NUMBER.test(t)) drop.add(after);
    else if (t.length <= 100 && !markerRe.test(t)) {
      afters.push(after);
      seen.set(t, (seen.get(t) || 0) + 1);
      if (title(t) && !DIVISION.test(t)) titles.set(title(t), (titles.get(title(t)) || 0) + 1);
    }
  });
  // A division heading ("Sermon I. On Grace") that comes after markers
  // three times or more is the running head of its pages: the first copy
  // stays as its heading, the rest go. "CHAPTER 1", "CHAPTER 2" each stay.
  const kept = new Set();
  for (const j of afters) {
    const t = ls[j].trim();
    if (DIVISION.test(t)) {
      if (seen.get(t) >= 3 && kept.has(t)) drop.add(j);
      kept.add(t);
    } else if (seen.get(t) >= 3 || titles.get(title(t)) >= 2) drop.add(j);
  }
  return drop;
}

function prose(text, { rule }) {
  const all = lines(text);
  const header = readHeader(all);
  const { dropSections } = patterns(rule);
  const pageRe = new RegExp(rule.pagePattern || '\\[p\\.\\s*([0-9]+[a-z]?|[ivxlcdm]+)\\]', 'giu');
  const breakLevel = rule.breakLevel || 3;
  const max = rule.maxChars || DEFAULT_MAX;
  const min = rule.minChars ?? 60;
  const passages = [];
  const trail = [];
  let dropping = 0;
  let page = null;
  // A run too short to stand alone, held for the next passage.
  let carry = null;
  // The first and last page of the last passage made.
  let lastPages = null;
  // Paragraphs waiting to be cut, each with the pages its text runs over
  // and the headings it was written under.
  let paras = [];
  let cur = null;
  const endPara = () => {
    if (cur) paras.push(cur);
    cur = null;
  };
  // The page after the markers in s.
  const pageAfter = (s) => {
    let p = page;
    pageRe.lastIndex = 0;
    for (let m; (m = pageRe.exec(s));) p = m[1];
    return p;
  };
  const flush = () => {
    endPara();
    let piece = [];
    let len = 0;
    const emit = () => {
      if (!piece.length) return;
      const { heading } = piece[0];
      let first = piece[0].page;
      const last = piece[piece.length - 1].endPage;
      let body = piece.map(p => p.text).join('\n\n');
      piece = [];
      len = 0;
      let held = null;
      if (carry) {
        held = carry.text;
        if (carry.page !== null) first = carry.page;
        carry = null;
      }
      if ((held ? held.length + 2 : 0) + body.length < min) {
        carry = { text: held ? `${held}\n\n${body}` : body, page: first, endPage: last, heading };
        return;
      }
      const locator = first === null ? null : (last !== first ? `pp. ${first}-${last}` : `p. ${first}`);
      // A held run goes on the front of the first part, even past maxChars
      // by its few characters, so cutting never leaves it alone again.
      const parts = chunk(body, max);
      if (held) parts[0] = `${held}\n\n${parts[0]}`;
      for (const part of parts) passages.push({ kind: 'prose', heading, locator, text: part, refs: citedRefs(part) });
      lastPages = { first, last };
    };
    for (const p of paras) {
      if (len && len + p.text.length > max) emit();
      piece.push(p);
      len += p.text.length + 2;
    }
    emit();
    paras = [];
  };
  const dehyphenate = rule.dehyphenate !== false;
  const body = cleanLines(all.slice(header.start), rule);
  const debris = rule.pageDebris ? pageDebris(body, new RegExp(`^${pageRe.source}$`, 'iu')) : new Set();
  for (const [idx, raw] of body.entries()) {
    if (debris.has(idx)) continue;
    const h = atxHeading(raw);
    if (h) {
      const { level } = h;
      // A marker on a heading line moves the page and leaves the title.
      page = pageAfter(h.title);
      let title = h.title.replace(pageRe, '');
      if (title !== h.title) title = title.replace(/\s+/g, ' ').trim();
      if (dropping && level <= dropping) dropping = 0;
      if (dropping) continue;
      if (level <= breakLevel) flush(); else endPara();
      trail.length = Math.max(level - 1, 0);
      trail[level - 1] = title;
      if (startsWithAny(title, dropSections)) dropping = level;
      continue;
    }
    // Markers in a dropped section still move the page.
    if (dropping) { page = pageAfter(raw); continue; }
    if (!raw.trim()) { endPara(); continue; }
    // Text before a page marker is on the old page, text after it on the
    // new one; the markers themselves leave the text. A line holding only a
    // marker does not end the paragraph around it.
    let last = 0;
    let m;
    pageRe.lastIndex = 0;
    const segments = [];
    while ((m = pageRe.exec(raw))) {
      segments.push(raw.slice(last, m.index), { page: m[1] });
      last = m.index + m[0].length;
    }
    segments.push(raw.slice(last));
    for (const seg of segments) {
      if (typeof seg === 'object') { page = seg.page; continue; }
      const t = seg.trim();
      if (!t) continue;
      if (!cur) cur = { text: t, page, endPage: page, heading: trail.filter(Boolean).join(' › ') || null };
      else {
        if (dehyphenate && /\p{Ll}[-¬]$/u.test(cur.text) && /^\p{Ll}/u.test(t)) cur.text = cur.text.slice(0, -1) + t;
        else cur.text += ` ${t}`;
        cur.endPage = page;
      }
    }
  }
  flush();
  if (carry) {
    // A short run at the end of the file joins the passage before it when
    // both sit under the same heading, and otherwise stands alone.
    const prev = passages[passages.length - 1];
    if (prev && prev.heading === carry.heading && prev.text.length + carry.text.length < max) {
      prev.text += `\n\n${carry.text}`;
      prev.refs = citedRefs(prev.text);
      // The run may sit on a later page than the passage it joins.
      const { first, last } = lastPages;
      if (first !== null && carry.endPage !== null && carry.endPage !== last) {
        prev.locator = carry.endPage !== first ? `pp. ${first}-${carry.endPage}` : `p. ${first}`;
      }
    } else {
      const { page: a, endPage: b } = carry;
      const locator = a === null ? null : (b !== a ? `pp. ${a}-${b}` : `p. ${a}`);
      passages.push({ kind: 'prose', heading: carry.heading, locator, text: carry.text, refs: citedRefs(carry.text) });
    }
  }
  return { header, passages, warnings: passages.length ? [] : ['no text found'] };
}

// ── transcript ────────────────────────────────────────────────────────────
// Timed lines "[mm:ss] words" (minutes may pass 99) or "[h:mm:ss] words",
// gathered into passages of about chunkWords words (default 220) or
// chunkSeconds seconds (default 90), whichever comes first, located by their
// start and end times. A line with no time continues the one above. A file
// with no timed lines at all is read as prose instead.
const TIMED = /^\[(?:(\d{1,2}):)?(\d{1,3}):(\d{2})\]\s*(.*)$/;
const clock = (t) => {
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

function transcript(text, { rule }) {
  const all = lines(text);
  const header = readHeader(all);
  const words = rule.chunkWords || 220;
  const secs = rule.chunkSeconds || 90;
  const max = rule.maxChars || DEFAULT_MAX;
  const segs = [];
  let loose = 0;
  for (const line of cleanLines(all.slice(header.start), rule)) {
    const t = line.trim();
    if (!t) continue;
    const m = TIMED.exec(t);
    if (m) segs.push({ at: (parseInt(m[1] || '0', 10) * 3600) + parseInt(m[2], 10) * 60 + parseInt(m[3], 10), text: m[4].trim() });
    else if (segs.length) segs[segs.length - 1].text += ` ${t}`;
    else loose++;
  }
  const passages = [];
  let group = [];
  const emit = (endAt) => {
    if (!group.length) return;
    const body = group.map(g => g.text).filter(Boolean).join(' ');
    const locator = `${clock(group[0].at)}–${clock(endAt ?? group[group.length - 1].at)}`;
    for (const part of chunk(body, max)) passages.push({ kind: 'transcript', heading: header.title || null, locator, text: part, refs: citedRefs(part) });
    group = [];
  };
  let count = 0;
  for (const seg of segs) {
    if (group.length && (count >= words || seg.at - group[0].at >= secs)) { emit(seg.at); count = 0; }
    group.push(seg);
    count += seg.text.split(/\s+/).filter(Boolean).length;
  }
  emit(null);
  if (!segs.length) {
    const r = prose(text, { rule });
    return { ...r, warnings: ['no timed lines found; read as prose', ...r.warnings] };
  }
  const warnings = [];
  if (loose) warnings.push(`${loose} line(s) before the first timestamp left out`);
  return { header, passages, warnings };
}

const ADAPTERS = {
  'scripture-book': scriptureBook,
  'verse-notes': verseNotes,
  'verse-commentary': verseCommentary,
  sectioned,
  prose,
  transcript,
};

module.exports = { PARSER_VERSION, ADAPTERS, readHeader, chunk, citedRefs, splitTags, lines };
