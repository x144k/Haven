'use strict';

// Lookups over the resident bot's corpus index, shaped as the tools the bot
// calls: a verse in every translation, what writers said on a verse, a
// full-text search, one passage with its neighbours, and the sources on a
// shelf. Every result carries what a citation needs (source title, class,
// quoting limit, reference, page) so the bot never has to cite from memory.
//
// Copies of one text filed in several places (one essay under many verses)
// come back once, at the best-ranked place.

const { book, formatReference } = require('./refs');

// ── Psalm numbering ───────────────────────────────────────────────────────
// The Hebrew and English Bibles number most psalms one higher than the Greek
// (Septuagint) does, because the Greek joins 9-10 and 114-115 and splits 116
// and 147. Verse numbers can differ by a line or two as well, where one
// tradition counts a psalm's title as verse 1, so a verse found through this
// map is marked approximate.
const plus = (v, n) => (v === null ? null : v + n);

// A Hebrew/English psalm reference in Greek numbering.
function psalmToGreek(c, v) {
  if (c <= 9 || c >= 148) return { chapter: c, verse: v };
  if (c === 10) return { chapter: 9, verse: plus(v, 21) };
  if (c <= 113) return { chapter: c - 1, verse: v };
  if (c === 114) return { chapter: 113, verse: v };
  if (c === 115) return { chapter: 113, verse: plus(v, 8) };
  if (c === 116) return v !== null && v >= 10 ? { chapter: 115, verse: v - 9 } : { chapter: 114, verse: v };
  if (c <= 146) return { chapter: c - 1, verse: v };
  return v !== null && v >= 12 ? { chapter: 147, verse: v - 11 } : { chapter: 146, verse: v };
}

// A Greek psalm reference in Hebrew/English numbering.
function psalmFromGreek(c, v) {
  if (c <= 8 || c >= 148) return { chapter: c, verse: v };
  if (c === 9) return v !== null && v >= 22 ? { chapter: 10, verse: v - 21 } : { chapter: 9, verse: v };
  if (c <= 112) return { chapter: c + 1, verse: v };
  if (c === 113) return v !== null && v >= 9 ? { chapter: 115, verse: v - 8 } : { chapter: 114, verse: v };
  if (c === 114) return { chapter: 116, verse: v };
  if (c === 115) return { chapter: 116, verse: plus(v, 9) };
  if (c <= 145) return { chapter: c + 1, verse: v };
  if (c === 146) return { chapter: 147, verse: v };
  return { chapter: 147, verse: plus(v, 11) };
}

const GREEK = new Set(['lxx', 'greek', 'septuagint']);
const isGreek = v => GREEK.has(String(v || '').toLowerCase());
// The same test on a source row, in SQL.
const GREEK_SQL = `LOWER(COALESCE(s.versification, '')) IN (${[...GREEK].map(g => `'${g}'`).join(', ')})`;

// ── segments ──────────────────────────────────────────────────────────────
// A lookup runs over segments: { chapter, verse, verseEnd } within one
// chapter, all of it when verse is null, or { chapter, chapterEnd } for whole
// chapters chapter to chapterEnd. END stands for a chapter's last verse, and
// a range from verse 0 keeps the chapter's title.
const END = 999;
// A span is cut to this many chapters, the most any book has (the Greek
// psalter), so a slip such as "John 1-999" stays cheap.
const MAX_CHAPTERS = 151;

// Whole chapters a to b as one segment.
const whole = (a, b) => (a === b ? { chapter: a, verse: null, verseEnd: null } : { chapter: a, chapterEnd: b, verse: null, verseEnd: null });

// A run from chapter a, verse from, to chapter b, verse to (null: from the
// start of a chapter, or to its end) as at most three segments: its first
// chapter, the whole chapters between as one, and its last chapter, so the
// query stays small however many chapters the run spans.
function runSegments(a, from, b, to) {
  const part = (c, lo, hi) => (lo === null && hi === null ? whole(c, c) : { chapter: c, verse: lo ?? 0, verseEnd: hi ?? END });
  if (b < a) return [];
  if (a === b) return [part(a, from, to)];
  return [part(a, from, null), ...(b - a > 1 ? [whole(a + 1, b - 1)] : []), part(b, null, to)];
}

// ref as segments. A span that crosses chapters ("Matt 26:36-27:1", "John
// 14-16") runs from its first verse to the end of that chapter, through any
// whole chapters between, to its last verse.
function chapterSegments(ref) {
  const v = ref.verse ?? null;
  const ve = ref.verseEnd ?? null;
  const end = ref.chapterEnd ?? ref.chapter;
  if (end === ref.chapter) return [{ chapter: ref.chapter, verse: v, verseEnd: v === null ? null : ve ?? v }];
  const last = Math.min(end, ref.chapter + MAX_CHAPTERS - 1);
  // A cut span ends with the whole of its last chapter.
  return runSegments(ref.chapter, v, last, last === end ? ve : null);
}

// Where chapter c ends in the other numbering: the verse before the next
// chapter starts, when that starts partway through the same chapter there
// (Hebrew 9 ends at Greek 9:21), else the end of that chapter.
function lastIn(c, conv) {
  const end = conv(c, END);
  const next = conv(c + 1, 1);
  return { chapter: end.chapter, verse: next.chapter === end.chapter ? next.verse - 1 : END };
}

// One segment in the other Psalm numbering. Where that numbering splits the
// psalm (or the range crosses a split) it becomes several segments, so
// nothing asked for is lost; a chapter that begins inside it keeps its title.
function convertSegment({ chapter: c, chapterEnd: ce = c, verse: from, verseEnd: to }, conv) {
  const fromStart = from === null || from === 0;
  const a = conv(c, fromStart ? 1 : from);
  const z = from === null || to === END ? lastIn(ce, conv) : conv(c, to);
  return runSegments(a.chapter, fromStart && a.verse === 1 ? null : a.verse, z.chapter, z.verse === END ? null : z.verse);
}

// The segments of ref as a source in versification v numbers them, and
// whether they had to be converted. refs are taken to be in Hebrew/English
// numbering unless ref.versification says otherwise.
function inVersification(ref, v) {
  const segments = chapterSegments(ref);
  if (ref.book !== 'Ps' || isGreek(ref.versification) === isGreek(v)) return { segments, approx: false };
  const conv = isGreek(v) ? psalmToGreek : psalmFromGreek;
  return { segments: segments.flatMap(s => convertSegment(s, conv)), approx: true };
}

// The ways, as SQL, a passage (p.chapter, p.verse to p.verse_end) can
// overlap one of segments. Each names the book so that SQLite serves every
// one from an index.
function passageOn(book, segments) {
  return segments.map(({ chapter: c, chapterEnd: ce, verse: a, verseEnd: b }) => {
    if (ce !== undefined) return { sql: 'p.book = ? AND p.chapter BETWEEN ? AND ?', args: [book, c, ce] };
    return a === null
      ? { sql: 'p.book = ? AND p.chapter = ?', args: [book, c] }
      : { sql: 'p.book = ? AND p.chapter = ? AND p.verse <= ? AND p.verse_end >= ?', args: [book, c, b, a] };
  });
}

// The same for a passage_refs row, which covers chapter:verse (all the
// chapter when verse is null) through COALESCE(chapter_end, chapter):
// verse_end (all that chapter when verse_end is null): rows that start in a
// segment's chapters, and rows that start before them and run into them.
function refOn(book, segments) {
  return segments.flatMap(({ chapter: c, chapterEnd: ce, verse: a, verseEnd: b }) => {
    if (a === null) {
      return [
        ce === undefined
          ? { sql: 'pr.book = ? AND pr.chapter = ?', args: [book, c] }
          : { sql: 'pr.book = ? AND pr.chapter BETWEEN ? AND ?', args: [book, c, ce] },
        { sql: 'pr.book = ? AND pr.chapter_end >= ? AND pr.chapter < ?', args: [book, c, c] },
      ];
    }
    const reaches = '(pr.chapter_end > ? OR pr.verse_end IS NULL OR pr.verse_end >= ?)';
    return [
      { sql: `pr.book = ? AND pr.chapter = ? AND (pr.verse IS NULL OR pr.verse <= ?) AND ${reaches}`, args: [book, c, b, c, a] },
      { sql: `pr.book = ? AND pr.chapter_end >= ? AND pr.chapter < ? AND ${reaches}`, args: [book, c, c, c, a] },
    ];
  });
}

// Alternatives joined with OR; nothing matches when there are none.
function anyOf(parts) {
  if (!parts.length) return { sql: '0', args: [] };
  return { sql: `(${parts.map(x => `(${x.sql})`).join(' OR ')})`, args: parts.flatMap(x => x.args) };
}

// SQL for a row on ref (on is passageOn or refOn), where a psalm is matched
// in the numbering each source uses. The numbering test goes inside each
// alternative, which keeps them all indexed.
function onRef(ref, on) {
  const asked = on(ref.book, chapterSegments(ref));
  if (ref.book !== 'Ps') return anyOf(asked);
  const greek = isGreek(ref.versification);
  const other = on(ref.book, inVersification(ref, greek ? null : 'lxx').segments);
  const when = (not, parts) => parts.map(x => ({ sql: `${not ? 'NOT ' : ''}${GREEK_SQL} AND ${x.sql}`, args: x.args }));
  return anyOf([...when(!greek, asked), ...when(greek, other)]);
}

// ── results ───────────────────────────────────────────────────────────────
const SOURCE_FIELDS = 's.path, s.title, s.shelf, s.class AS source_class, s.rights AS source_rights, s.ocr, s.translation, s.versification, s.source_line';
const PASSAGE_FIELDS = 'p.id, p.source_id, p.ord, p.kind, p.book, p.chapter, p.verse, p.verse_end, p.heading, p.locator, p.author, p.year, p.work, p.tags, p.class, p.rights, p.part, p.hash, p.text';

// One passage row as the bot sees it.
function shape(r) {
  const out = {
    id: r.id,
    kind: r.kind,
    text: r.text,
    source: { path: r.path, title: r.title, shelf: r.shelf, translation: r.translation || null, ocr: !!r.ocr },
    class: r.class || r.source_class,
    rights: r.rights || r.source_rights,
    ref: r.book ? { book: r.book, chapter: r.chapter, verse: r.verse, verseEnd: r.verse_end } : null,
    heading: r.heading || null,
    locator: r.locator || null,
    author: r.author || null,
    year: r.year ?? null,
    work: r.work || null,
    tags: r.tags ? JSON.parse(r.tags) : [],
    part: r.part ?? null,
  };
  out.citation = citation(out);
  return out;
}

// "John 14:28 (KJV)", "Ann Writer, On Peace, Book 2 (300), on John 14:27-28",
// "A Book, Part One, pp. 1-2".
function citation(p) {
  const where = p.ref && p.ref.chapter !== null && p.ref.chapter !== undefined
    ? formatReference({ book: p.ref.book, chapter: p.ref.chapter, verse: p.ref.verse ? p.ref.verse : null, verseEnd: p.ref.verseEnd })
    : null;
  if (p.kind === 'verse' || p.kind === 'title' || p.kind === 'note' || p.kind === 'subscription') {
    const label = p.kind === 'verse' && p.locator ? where.replace(/:\d+$/, `:${p.locator}`) : where;
    const extra = p.kind === 'note' ? ' note' : p.kind === 'title' ? ' title' : '';
    return `${label}${extra} (${p.source.translation || p.source.title})`;
  }
  if (p.author) {
    const who = [p.author, p.work].filter(Boolean).join(', ');
    return `${who}${p.year !== null ? ` (${p.year})` : ''}${where ? `, on ${where}` : ''}`;
  }
  return [p.source.title, p.heading && p.heading !== p.source.title ? p.heading : null, p.locator].filter(Boolean).join(', ');
}

// The first want rows of stmt (a query ending in LIMIT ? OFFSET ?) that pass
// keep and are not copies of a row already taken. It reads a page at a time
// until it has them or the rows run out, since filtering after a fixed LIMIT
// can leave too few, or none, where enough exist further down.
function collect(stmt, args, want, keep = () => true) {
  const seen = new Set();
  const out = [];
  let size = Math.max(want * 3, 30);
  for (let offset = 0; out.length < want; offset += size, size *= 2) {
    const rows = stmt.all(...args, size, offset);
    for (const r of rows) {
      if (!keep(r) || seen.has(r.hash)) continue;
      seen.add(r.hash);
      out.push(r);
      if (out.length >= want) break;
    }
    if (rows.length < size) break;
  }
  return out;
}

const placeholders = list => list.map(() => '?').join(', ');

// A search query as FTS5 MATCH text: each quoted part is a phrase and every
// other word a term, all quoted so no FTS syntax gets through. Control
// characters go (FTS5 ends a query at a NUL), a repeated term counts once,
// and only the first MAX_TERMS terms of the first MAX_QUERY characters are
// kept, because a search blocks the event loop and its cost grows faster
// than the query. A word matches as a prefix when it ends in two or more
// letters or digits, so "Ps 23" finds "Psalm 23", but "it's" or "a" does not
// expand to every word starting so.
const MAX_QUERY = 500;
const MAX_TERMS = 24;

function matchQuery(query, any) {
  const q = String(query || '').normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, MAX_QUERY);
  const seen = new Set();
  const terms = [];
  for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) {
    const phrase = m[1] !== undefined;
    const text = phrase ? m[1] : m[2];
    const words = text.match(/[\p{L}\p{M}\p{N}]+/gu);
    if (!words) continue;
    const key = `${phrase ? '"' : ''}${words.join(' ').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const quoted = `"${text.replace(/"/g, '""')}"`;
    // Letters and digits counted as characters, not UTF-16 units or marks.
    const tail = [...words[words.length - 1]].filter(ch => /[\p{L}\p{N}]/u.test(ch)).length;
    terms.push(!phrase && tail >= 2 ? `${quoted}*` : quoted);
    if (terms.length === MAX_TERMS) break;
  }
  return terms.length ? terms.join(any ? ' OR ' : ' ') : null;
}

// ── tools ─────────────────────────────────────────────────────────────────

// The verses of ref in every translation the index holds (or only those in
// translations). ref is { book, chapter, verse?, verseEnd?, chapterEnd? }, as
// parseReferences gives it; a whole chapter when verse is null. Each
// translation comes back as
//   { translation, title, approx, verses: [...] }
function lookupVerse(db, ref, { translations = [] } = {}) {
  if (!book(ref.book)) throw new Error(`unknown book "${ref.book}"`);
  const sources = db.prepare(`SELECT id, path, title, translation, versification FROM sources WHERE adapter = 'scripture-book' AND book = ?${translations.length ? ` AND translation IN (${placeholders(translations)})` : ''} ORDER BY translation, path`)
    .all(ref.book, ...translations);
  const out = [];
  for (const s of sources) {
    const { segments, approx } = inVersification(ref, s.versification);
    const on = anyOf(passageOn(ref.book, segments));
    const rows = db.prepare(`SELECT ${PASSAGE_FIELDS}, ${SOURCE_FIELDS} FROM passages p JOIN sources s ON s.id = p.source_id
      WHERE p.source_id = ? AND p.kind IN ('verse', 'title') AND ${on.sql} ORDER BY p.ord`)
      .all(s.id, ...on.args);
    if (rows.length) out.push({ translation: s.translation || s.title, title: s.title, approx, verses: rows.map(shape) });
  }
  return out;
}

// What writers said on a verse: excerpts filed under it (exact headings
// first, then the narrowest ranges, each by date), and separately the
// essays and notes that cite it: those naming the verse itself before those
// naming a range or only the chapter, and each of those by how few other
// verses they cite. ref is as for lookupVerse. A psalm is matched in the
// numbering each source uses; a hit found through the other numbering is
// marked approx and its citation says which numbering it uses.
//   classes      only these classes (default: all)
//   excludeTags  leave out excerpts with a tag starting with one of these
//   limit        excerpts to return (default 20); citing passages get half
function commentaryOn(db, ref, { classes = [], excludeTags = [], limit = 20 } = {}) {
  const classSql = classes.length ? ` AND COALESCE(p.class, s.class) IN (${placeholders(classes)})` : '';
  const keep = r => !(excludeTags.length && r.tags && JSON.parse(r.tags).some(t => excludeTags.some(x => t.startsWith(x))));
  const onPassage = onRef(ref, passageOn);
  const excerpts = db.prepare(`SELECT ${PASSAGE_FIELDS}, ${SOURCE_FIELDS} FROM passages p JOIN sources s ON s.id = p.source_id
    WHERE p.kind = 'excerpt' AND ${onPassage.sql}${classSql}
    ORDER BY (p.verse = p.verse_end) DESC, (p.verse_end - p.verse), COALESCE(p.year, 99999), p.source_id, p.ord LIMIT ? OFFSET ?`);
  const onCite = onRef(ref, refOn);
  const cited = db.prepare(`SELECT ${PASSAGE_FIELDS}, ${SOURCE_FIELDS},
      MIN(CASE WHEN pr.verse IS NULL THEN 2 WHEN pr.chapter_end IS NULL AND pr.verse = pr.verse_end THEN 0 ELSE 1 END) AS aim
    FROM passage_refs pr
    JOIN passages p ON p.id = pr.passage_id JOIN sources s ON s.id = p.source_id
    WHERE ${onCite.sql} AND p.kind <> 'guard'${classSql}
    GROUP BY p.id
    ORDER BY aim, (SELECT COUNT(*) FROM passage_refs x WHERE x.passage_id = p.id), p.source_id, p.ord LIMIT ? OFFSET ?`);
  const asked = isGreek(ref.versification);
  const mark = (r) => {
    const out = shape(r);
    out.approx = ref.book === 'Ps' && isGreek(r.versification) !== asked;
    // A citation that names a verse names it in the source's own numbering.
    if (out.approx && out.ref) out.citation += isGreek(r.versification) ? ' (Greek numbering)' : ' (Hebrew numbering)';
    return out;
  };
  return {
    excerpts: collect(excerpts, [...onPassage.args, ...classes], limit, keep).map(mark),
    citedBy: collect(cited, [...onCite.args, ...classes], Math.max(1, Math.floor(limit / 2)), keep).map(mark),
  };
}

// Full-text search. Every word must appear (or any, with any: true); each
// part in double quotes is one phrase. Ranked by BM25 with headings
// weighted above body text. Sections marked as guards are left out unless
// kinds asks for them.
//   classes, shelves, kinds, books  filters; limit (default 10)
function search(db, query, { any = false, classes = [], shelves = [], kinds = [], books = [], limit = 10 } = {}) {
  const match = matchQuery(query, any);
  if (!match) return [];
  const where = ['passages_fts MATCH ?'];
  const args = [match];
  if (shelves.length) { where.push(`s.shelf IN (${placeholders(shelves)})`); args.push(...shelves); }
  if (kinds.length) { where.push(`p.kind IN (${placeholders(kinds)})`); args.push(...kinds); } else where.push("p.kind <> 'guard'");
  if (books.length) { where.push(`p.book IN (${placeholders(books)})`); args.push(...books); }
  if (classes.length) { where.push(`COALESCE(p.class, s.class) IN (${placeholders(classes)})`); args.push(...classes); }
  // p.id breaks ties so the pages collect reads neither skip nor repeat rows.
  const stmt = db.prepare(`SELECT ${PASSAGE_FIELDS}, ${SOURCE_FIELDS}, snippet(passages_fts, 0, '«', '»', '…', 24) AS snippet
    FROM passages_fts JOIN passages p ON p.id = passages_fts.rowid JOIN sources s ON s.id = p.source_id
    WHERE ${where.join(' AND ')} ORDER BY bm25(passages_fts, 1.0, 4.0), p.id LIMIT ? OFFSET ?`);
  return collect(stmt, args, limit).map(r => ({ ...shape(r), snippet: r.snippet }));
}

// One passage and up to context passages either side of it in its source.
function getPassage(db, id, { context = 0 } = {}) {
  const row = db.prepare(`SELECT ${PASSAGE_FIELDS}, ${SOURCE_FIELDS} FROM passages p JOIN sources s ON s.id = p.source_id WHERE p.id = ?`).get(id);
  if (!row) return null;
  const n = Math.max(0, Math.min(context, 10));
  const around = n ? db.prepare(`SELECT ${PASSAGE_FIELDS}, ${SOURCE_FIELDS} FROM passages p JOIN sources s ON s.id = p.source_id
    WHERE p.source_id = ? AND p.ord BETWEEN ? AND ? AND p.id <> ? ORDER BY p.ord`).all(row.source_id, row.ord - n, row.ord + n, id) : [];
  return {
    passage: shape(row),
    before: around.filter(r => r.ord < row.ord).map(shape),
    after: around.filter(r => r.ord > row.ord).map(shape),
    sourceLine: row.source_line || null,
  };
}

// Sources by shelf, class or words in the title or source line.
function listSources(db, { shelf = null, cls = null, query = null, limit = 50 } = {}) {
  const where = [];
  const args = [];
  if (shelf) { where.push("(shelf = ? OR path LIKE ? ESCAPE '\\')"); args.push(shelf, `${shelf.replace(/[%_\\]/g, '\\$&')}/%`); }
  if (cls) { where.push('class = ?'); args.push(cls); }
  for (const w of String(query || '').split(/\s+/).filter(Boolean)) {
    where.push("(title LIKE ? ESCAPE '\\' OR source_line LIKE ? ESCAPE '\\')");
    const like = `%${w.replace(/[%_\\]/g, '\\$&')}%`;
    args.push(like, like);
  }
  return db.prepare(`SELECT path, title, shelf, class, rights, ocr, translation, book, passage_count FROM sources
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY path LIMIT ?`).all(...args, limit)
    .map(r => ({ ...r, ocr: !!r.ocr }));
}

module.exports = { lookupVerse, commentaryOn, search, getPassage, listSources, citation, psalmToGreek, psalmFromGreek, inVersification };
