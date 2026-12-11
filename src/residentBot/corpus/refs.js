'use strict';

// Scripture references for the resident bot's corpus: the canonical book list
// with the names and abbreviations people type, and a parser that finds
// references such as "Jn 14:28", "1 Cor 15:3-4", "Ps 90(91)" or
// "Matt 4:6; Ps 91:11-13" in free text.
//
// Book ids follow the OSIS abbreviations (Gen, 1Sam, Ps, John, Rev ...), so a
// corpus built here can be read by other tools. Books outside the Protestant
// canon carry the names the Septuagint and the Fathers use for them.
//
// Short abbreviations that are also English words ("Is", "Am", "Job", "Acts")
// would turn ordinary sentences into references, so the parser is strict
// about them: a reference needs a chapter number right after the name, and a
// bare chapter ("Job 3") counts only when the name was typed with a capital.

const BOOKS = [
  // Old Testament, in the order of the English Bible.
  ['Gen', 'Genesis', 'OT', ['gen', 'gn', 'ge']],
  ['Exod', 'Exodus', 'OT', ['exod', 'exo', 'ex']],
  ['Lev', 'Leviticus', 'OT', ['lev', 'lv', 'le']],
  ['Num', 'Numbers', 'OT', ['num', 'nm', 'nu']],
  ['Deut', 'Deuteronomy', 'OT', ['deut', 'dt', 'de']],
  ['Josh', 'Joshua', 'OT', ['josh', 'jos', 'jsh']],
  ['Judg', 'Judges', 'OT', ['judg', 'jdg', 'jg']],
  ['Ruth', 'Ruth', 'OT', ['ruth', 'ru', 'rth']],
  ['1Sam', '1 Samuel', 'OT', ['1sam', '1sa', '1sm', '1kingdoms', '1kgdms', '1reigns']],
  ['2Sam', '2 Samuel', 'OT', ['2sam', '2sa', '2sm', '2kingdoms', '2kgdms', '2reigns']],
  ['1Kgs', '1 Kings', 'OT', ['1kgs', '1ki', '1kg', '1kings', '3kingdoms', '3kgdms', '3reigns']],
  ['2Kgs', '2 Kings', 'OT', ['2kgs', '2ki', '2kg', '2kings', '4kingdoms', '4kgdms', '4reigns']],
  ['1Chr', '1 Chronicles', 'OT', ['1chr', '1ch', '1chron', '1paralipomenon', '1par']],
  ['2Chr', '2 Chronicles', 'OT', ['2chr', '2ch', '2chron', '2paralipomenon', '2par']],
  // "2 Esdras" is Ezra-Nehemiah in Septuagint usage (4 Ezra in the English Apocrypha); file names rely on the former.
  ['Ezra', 'Ezra', 'OT', ['ezra', 'ezr', '2esdras']],
  ['Neh', 'Nehemiah', 'OT', ['neh', 'ne']],
  ['Esth', 'Esther', 'OT', ['esth', 'est', 'es']],
  ['Job', 'Job', 'OT', ['job', 'jb']],
  ['Ps', 'Psalms', 'OT', ['ps', 'psa', 'psalm', 'psalms', 'pss', 'pslm']],
  ['Prov', 'Proverbs', 'OT', ['prov', 'pro', 'prv', 'pr']],
  ['Eccl', 'Ecclesiastes', 'OT', ['eccl', 'ecc', 'eccles', 'qoh', 'qoheleth']],
  ['Song', 'Song of Songs', 'OT', ['song', 'sng', 'songofsongs', 'songofsolomon', 'canticles', 'cant', 'sos']],
  ['Isa', 'Isaiah', 'OT', ['isa', 'is']],
  ['Jer', 'Jeremiah', 'OT', ['jer', 'je', 'jr']],
  ['Lam', 'Lamentations', 'OT', ['lam', 'la']],
  ['Ezek', 'Ezekiel', 'OT', ['ezek', 'eze', 'ezk']],
  ['Dan', 'Daniel', 'OT', ['dan', 'da', 'dn']],
  ['Hos', 'Hosea', 'OT', ['hos', 'ho']],
  ['Joel', 'Joel', 'OT', ['joel', 'jl']],
  ['Amos', 'Amos', 'OT', ['amos', 'am']],
  ['Obad', 'Obadiah', 'OT', ['obad', 'ob', 'oba']],
  ['Jonah', 'Jonah', 'OT', ['jonah', 'jon', 'jnh']],
  ['Mic', 'Micah', 'OT', ['mic', 'mi']],
  ['Nah', 'Nahum', 'OT', ['nah', 'na']],
  ['Hab', 'Habakkuk', 'OT', ['hab', 'hb']],
  ['Zeph', 'Zephaniah', 'OT', ['zeph', 'zep', 'zp']],
  ['Hag', 'Haggai', 'OT', ['hag', 'hg']],
  ['Zech', 'Zechariah', 'OT', ['zech', 'zec', 'zc']],
  ['Mal', 'Malachi', 'OT', ['mal', 'ml']],
  // Books the Septuagint holds beyond the Hebrew canon.
  ['Tob', 'Tobit', 'DC', ['tob', 'tb', 'tobias']],
  ['Jdt', 'Judith', 'DC', ['jdt', 'jth', 'jdth']],
  ['EsthGr', 'Esther (Greek)', 'DC', ['esthgr', 'addesth', 'gkesth', 'esthergreek']],
  ['Wis', 'Wisdom of Solomon', 'DC', ['wis', 'wisd', 'wisdom', 'wisdomofsolomon']],
  ['Sir', 'Sirach', 'DC', ['sir', 'sirach', 'ecclus', 'ecclesiasticus', 'wisdomofsirach']],
  ['Bar', 'Baruch', 'DC', ['bar', 'baruch']],
  ['EpJer', 'Letter of Jeremiah', 'DC', ['epjer', 'letjer', 'letterofjeremiah', 'epistleofjeremiah', 'epistleofjeremy']],
  ['PrAzar', 'Prayer of Azariah', 'DC', ['prazar', 'azariah', 'prayerofazariah', 'songofthethreeyouths', 'songofthree']],
  ['Sus', 'Susanna', 'DC', ['sus', 'susanna']],
  ['Bel', 'Bel and the Dragon', 'DC', ['bel', 'belandthedragon']],
  ['1Macc', '1 Maccabees', 'DC', ['1macc', '1mac', '1mc', '1maccabees']],
  ['2Macc', '2 Maccabees', 'DC', ['2macc', '2mac', '2mc', '2maccabees']],
  ['3Macc', '3 Maccabees', 'DC', ['3macc', '3mac', '3mc', '3maccabees']],
  ['4Macc', '4 Maccabees', 'DC', ['4macc', '4mac', '4mc', '4maccabees']],
  ['1Esd', '1 Esdras', 'DC', ['1esd', '1esdras']],
  ['2Esd', '2 Esdras (4 Ezra)', 'DC', ['2esd', '4ezra', '4esdras']],
  ['PrMan', 'Prayer of Manasseh', 'DC', ['prman', 'manasseh', 'prayerofmanasseh', 'prayerofmanasses']],
  ['Ps151', 'Psalm 151', 'DC', ['ps151', 'psalm151']],
  ['Odes', 'Odes', 'DC', ['odes']],
  ['PssSol', 'Psalms of Solomon', 'DC', ['psssol', 'psalmsofsolomon']],
  ['1En', '1 Enoch', 'DC', ['1en', '1enoch']],
  // New Testament.
  ['Matt', 'Matthew', 'NT', ['matt', 'mat', 'mt']],
  ['Mark', 'Mark', 'NT', ['mark', 'mrk', 'mk', 'mr']],
  ['Luke', 'Luke', 'NT', ['luke', 'luk', 'lk']],
  ['John', 'John', 'NT', ['john', 'jhn', 'jn', 'joh']],
  ['Acts', 'Acts', 'NT', ['acts', 'act', 'ac']],
  ['Rom', 'Romans', 'NT', ['rom', 'ro', 'rm']],
  ['1Cor', '1 Corinthians', 'NT', ['1cor', '1co']],
  ['2Cor', '2 Corinthians', 'NT', ['2cor', '2co']],
  ['Gal', 'Galatians', 'NT', ['gal', 'ga']],
  ['Eph', 'Ephesians', 'NT', ['eph', 'ephes']],
  ['Phil', 'Philippians', 'NT', ['phil', 'php', 'pp']],
  ['Col', 'Colossians', 'NT', ['col']],
  ['1Thess', '1 Thessalonians', 'NT', ['1thess', '1th', '1thes']],
  ['2Thess', '2 Thessalonians', 'NT', ['2thess', '2th', '2thes']],
  ['1Tim', '1 Timothy', 'NT', ['1tim', '1ti', '1tm']],
  ['2Tim', '2 Timothy', 'NT', ['2tim', '2ti', '2tm']],
  ['Titus', 'Titus', 'NT', ['titus', 'tit']],
  ['Phlm', 'Philemon', 'NT', ['phlm', 'philem', 'phm']],
  ['Heb', 'Hebrews', 'NT', ['heb']],
  ['Jas', 'James', 'NT', ['jas', 'jm', 'jam']],
  ['1Pet', '1 Peter', 'NT', ['1pet', '1pe', '1pt', '1p']],
  ['2Pet', '2 Peter', 'NT', ['2pet', '2pe', '2pt', '2p']],
  ['1John', '1 John', 'NT', ['1john', '1jn', '1jo', '1jhn']],
  ['2John', '2 John', 'NT', ['2john', '2jn', '2jo', '2jhn']],
  ['3John', '3 John', 'NT', ['3john', '3jn', '3jo', '3jhn']],
  ['Jude', 'Jude', 'NT', ['jude', 'jud']],
  ['Rev', 'Revelation', 'NT', ['rev', 're', 'rv', 'revelation', 'revelations', 'apocalypse', 'apoc']],
].map(([id, name, part, aliases], order) => ({ id, name, part, order, aliases }));

const BY_ID = new Map(BOOKS.map(b => [b.id, b]));

// Books of one chapter: "Jude 3" is verse 3, not chapter 3.
const ONE_CHAPTER = new Set(['Obad', 'Phlm', '2John', '3John', 'Jude', 'EpJer', 'PrMan', 'Ps151']);

// Short abbreviations that are also English words or common tokens ("is",
// "am", "re", "Mr"). As typed they count only with a capital letter, so "the
// ratio is 5:3" stays a sentence. Longer names ("acts 2:38") count in any case
// when a verse follows, which is how people type them in chat.
const NEEDS_CAPITAL = new Set(['is', 'am', 'ex', 'es', 'de', 'ne', 're', 'ho', 'la', 'mi', 'na', 'ob', 'ro', 'da', 'ac', 'pp', 'ge', 'le', 'nu', 'mr', 'ga', 'je', 'pr', 'ru', 'ml']);

// Lowercased, with spaces, dots and apostrophes removed and leading ordinal
// words turned into digits: "First Corinthians" -> "1corinthians",
// "III Kingdoms" -> "3kingdoms", "Song of Songs" -> "songofsongs".
function normalizeName(raw) {
  let s = String(raw || '').toLowerCase().replace(/[.'’]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(first|1st|i)\s+/, '1 ').replace(/^(second|2nd|ii)\s+/, '2 ')
    .replace(/^(third|3rd|iii)\s+/, '3 ').replace(/^(fourth|4th|iv)\s+/, '4 ');
  return s.replace(/\s+/g, '');
}

const ALIAS = new Map();
for (const b of BOOKS) {
  ALIAS.set(normalizeName(b.name), b.id);
  ALIAS.set(b.id.toLowerCase(), b.id);
  for (const a of b.aliases) ALIAS.set(a, b.id);
}
// Full names in a few more spellings people use.
for (const [n, id] of [
  ['1 Samuel', '1Sam'], ['2 Samuel', '2Sam'], ['1 Kings', '1Kgs'], ['2 Kings', '2Kgs'],
  ['1 Corinthians', '1Cor'], ['2 Corinthians', '2Cor'], ['1 Thessalonians', '1Thess'],
  ['2 Thessalonians', '2Thess'], ['1 Timothy', '1Tim'], ['2 Timothy', '2Tim'],
  ['1 Peter', '1Pet'], ['2 Peter', '2Pet'], ['Song of Solomon', 'Song'], ['Canticle of Canticles', 'Song'],
  ['Revelation of John', 'Rev'], ['Lamentations of Jeremiah', 'Lam'], ['Wisdom of Sirach', 'Sir'],
]) ALIAS.set(normalizeName(n), id);

// The id for a typed or file-name book name, or null.
function bookId(raw) {
  const n = normalizeName(String(raw || '').replace(/_/g, ' '));
  return ALIAS.get(n) || null;
}

function book(id) { return BY_ID.get(id) || null; }

// Every alias as a regex alternative, longest first so "1 John" beats "John".
// Numbered books also take "I John", "First John" and "1st John"; long names
// take any spacing ("Song of Songs", "SongofSongs").
const ORDINAL = { 1: '(?:1|I|First|1st)', 2: '(?:2|II|Second|2nd)', 3: '(?:3|III|Third|3rd)', 4: '(?:4|IV|Fourth|4th)' };
// A space inside a reference is any whitespace but a line break, so a list
// of names or numbers on separate lines ("1. Mark\n2. Luke") is not read as
// one, while thin, no-break and ideographic spaces still count.
const SP = '[^\\S\\r\\n\\u2028\\u2029]';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function aliasPattern(alias) {
  const m = /^([1-4])(.+)$/.exec(alias);
  const rest = m ? m[2] : alias;
  const body = rest.length > 6 ? rest.split('').map(esc).join(`${SP}*`) : esc(rest);
  return m ? `${ORDINAL[m[1]]}${SP}*${body}` : body;
}
const NAMES = [...ALIAS.keys()].sort((a, b) => b.length - a.length).map(aliasPattern).join('|');
// A chapter or verse: at most three digits, never cut from a longer number,
// so "Is 2024" is not Isaiah 202. Text never cites a chapter or verse as 0
// or with a leading zero, so the times in "my job 9:00-5:00" are not verses.
const NUM = '([1-9]\\d{0,2})(?!\\d)';
// Between chapter and verse: a colon with any spacing, or a dot with none
// ("John 14.28"), so "John 3. 16 people came" is not John 3:16.
const SEP = `(?:${SP}*:${SP}*|\\.)`;
// A dash before the end of a range. A dash with a space on at least one side
// sets references apart, so its end may not be the ordinal of the next one:
// "John 3:16 - 1 Cor 13:4" is two references. An unspaced dash is a range:
// "Ps 23:1-3 John 10:11" is Psalms 23:1-3 and John 10:11.
const NOT_REF = `(?!(?:${NAMES})\\.?${SP}*\\d)`;
const DASH = `(?:${SP}+[-–—]${SP}*${NOT_REF}|[-–—]${SP}+${NOT_REF}|[-–—])`;
// name, optional dot, chapter, an optional bracketed number for the other
// numbering of the Psalms ("Ps 90(91)"), then a verse or verse span
// ("15:3-4", "26:36-27:1") or a span of chapters ("14-16", "1-2:3").
const REF_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])(${NAMES})\\.?${SP}*${NUM}(?:${SP}*\\(${NUM}\\))?` +
  `(?:${SEP}${NUM}[a-c]?(?:${DASH}(?:${NUM}${SEP})?${NUM}[a-c]?)?` +
  `|${DASH}${NUM}(?:${SEP}${NUM})?)?`,
  'giu',
);
// What may follow a verse reference and belong to it: more verses of the same
// chapter (", 14" or ", 14-16") or another chapter of the same book
// ("; 6:23", ", 6:23" or "; 6:23-7:2"). A bare number after a semicolon is
// left alone. A glued "f" or "ff" ("14f") is part of the item.
const TAIL_RE = new RegExp(
  `${SP}*([,;])${SP}*${NUM}(?:${SEP}${NUM})?[a-c]?(?:${DASH}(?:${NUM}${SEP})?${NUM}[a-c]?)?(?:ff?)?(?![\\p{L}\\d]|${SEP}\\d)`,
  'yiu',
);
// After a bare verse in a list, what shows the citation could end there:
// "John 3:16, 18." or "18 and 20", a bracket or slash ("17 (NASB)", "18/20"),
// "or", or a translation tag ("18 KJV", "12 NA28"), but not "John 3:16, 5
// times" or a book name. The tag is told by its capitals, so the words are
// spelt out in both cases rather than matched without case.
const CITE_END = new RegExp(
  `${SP}*(?:$|[\\r\\n\\u2028\\u2029.,;:!?()\\[\\]{}/"'‘’“”«»…–—*_|\`<¹²³\\u2070-\\u2079-]|(?:[Aa]nd|[Oo]r|[Ff]{1,2})(?!\\p{L})` +
  `|\\p{Lu}[\\p{Lu}\\d]{1,5}(?![\\p{L}\\p{N}])|&)`,
  'yu',
);
// The same pattern anchored where it is tried, to tell "John 11:11, 14" (a
// verse) from "Phlm 1:6, 2 Jn 1" (the start of the next reference).
const REF_AT = new RegExp(REF_RE.source, 'yiu');
// A chapter followed by a verse too long to be one ("John 1:1234").
const SEP_DIGIT = new RegExp(`${SEP}\\d`, 'y');
const ORDINAL_PREFIX = /^(?:1st|2nd|3rd|4th|[1-4]|IV|I{1,3}|First|Second|Third|Fourth)\s*/i;
// An ordinal glued to a capitalised name ("1stJohn", "IICor", "IJn").
// Asking for a capital and then a small letter keeps tokens such as
// "IP 10.0" and "iMac" out.
const GLUED_ORDINAL = /^(1st|2nd|3rd|4th|First|Second|Third|Fourth|IV|I{1,3})(?=\p{Lu}\p{Ll})/u;
// What follows a name when a colon comes before the verse: "Jn3:16",
// "Ps90(91):3", "IJn 3:16".
const COLON_VERSE = new RegExp(`^\\.?${SP}*\\d+(?:${SP}*\\(\\d+\\))?${SP}*:`);

const num = (s) => (s === undefined || s === null || s === '' ? null : parseInt(s, 10));

// Find every reference in text. Each is
//   { book, chapter, verse, verseEnd, chapterEnd, alt, text, index }
// verse is null for a whole chapter; chapterEnd is set for a span of chapters
// ("John 14-16") or a verse span that crosses one ("Matt 26:36-27:1"); alt is
// the bracketed other number ("Ps 90(91)" gives chapter 90, alt 91). A list
// ("John 11:11, 14" or "Rom 3:23; 6:23") comes back as one entry per item.
function parseReferences(text) {
  const out = [];
  const s = String(text || '');
  REF_RE.lastIndex = 0;
  let m;
  while ((m = REF_RE.exec(s))) {
    const typedName = m[1];
    let name = typedName.replace(/\s+/g, ' ');
    let id = bookId(name);
    let gluedRoman = false;
    if (!id && GLUED_ORDINAL.test(name)) {
      gluedRoman = /^I/.test(name);
      name = name.replace(GLUED_ORDINAL, '$1 ');
      id = bookId(name);
    }
    if (!id) continue;
    // The capital that counts is the name's, after any ordinal ("1st John",
    // "2 Esdras").
    const shown = /^[1-4]/.test(normalizeName(name)) ? name.replace(ORDINAL_PREFIX, '') : name;
    const capital = /^\p{Lu}/u.test(shown);
    const hasVerse = m[4] !== undefined;
    if (NEEDS_CAPITAL.has(normalizeName(typedName)) && !capital) continue;
    if (!hasVerse && !capital && !ONE_CHAPTER.has(id)) continue;
    // A name glued to its number ("PS5", "MI6", "ES5.1") is a token or a
    // version, not a chapter. With a colon and a verse ("Jn3:16") it counts,
    // and so does a dot and a verse after a name with a small letter
    // ("Jn3.16"); a version in capitals ("ES5.1") stays out.
    const afterName = m[0].slice(typedName.length);
    const colonVerse = hasVerse && COLON_VERSE.test(afterName);
    if (/^\d/.test(afterName) && !(colonVerse || (hasVerse && /\p{Ll}/u.test(typedName)))) continue;
    // A Roman numeral glued to a name ("IJn", "IMac") is also how product
    // names start ("IMac 27.5"), so it counts only with a colon before the verse.
    if (gluedRoman && !colonVerse) continue;
    // A full name and a full stop end a sentence, so "his name John. 14 And"
    // is no chapter; an abbreviation's dot ("Jn. 14") is kept.
    if (!hasVerse && m[0].charAt(typedName.length) === '.' && normalizeName(typedName) === normalizeName(book(id).name)) continue;
    SEP_DIGIT.lastIndex = REF_RE.lastIndex;
    if (!hasVerse && SEP_DIGIT.test(s)) continue;

    let chapter = num(m[2]);
    let verse = num(m[4]);
    let verseEnd = num(m[6]);
    let chapterEnd = num(m[5]);
    const spanEnd = num(m[7]);
    const spanVerse = num(m[8]);
    const oneChapter = ONE_CHAPTER.has(id) && !hasVerse && spanVerse === null;
    if (oneChapter) {
      // In a book of one chapter a lone number is the verse: "Jude 3".
      verse = chapter;
      verseEnd = spanEnd || chapter;
      chapter = 1;
    } else if (spanEnd !== null) {
      chapterEnd = spanEnd;
      // "Gen 1-2:3" runs from the start of chapter 1 to 2:3.
      if (spanVerse !== null) {
        verse = 1;
        verseEnd = spanVerse;
      }
    }
    if (verse !== null && verseEnd === null) verseEnd = verse;
    if (chapterEnd === chapter) chapterEnd = null;
    let text = m[0].trim();
    // A range that runs backwards ("John 3:16 - 14 people") is no range:
    // keep its start and read on from the dash.
    if (chapterEnd !== null ? chapterEnd < chapter : verseEnd < verse) {
      const dash = m[0].search(/[-–—]/);
      text = m[0].slice(0, dash).trim();
      REF_RE.lastIndex = m.index + dash;
      chapterEnd = null;
      if (spanEnd !== null && !oneChapter) verse = null;
      verseEnd = verse;
    }
    const first = { book: id, chapter, verse, verseEnd, chapterEnd, alt: num(m[3]), text, index: m.index };
    out.push(first);
    if (verse === null) continue;

    let prev = first;
    TAIL_RE.lastIndex = REF_RE.lastIndex;
    let t;
    while ((t = TAIL_RE.exec(s))) {
      const [, mark, a, b, ce, c] = t;
      let all = t[0];
      let item;
      if (b !== undefined) item = { chapter: num(a), verse: num(b) };
      // The list goes on in the chapter the item before it ended in.
      else if (mark === ',') item = { chapter: prev.chapterEnd ?? prev.chapter, verse: num(a) };
      else break;
      item.verseEnd = num(c) ?? item.verse;
      item.chapterEnd = num(ce) === item.chapter ? null : num(ce);
      // As for the first reference, a range that runs backwards ("18-1 Cor
      // 13:4") is no range: keep the item's start and read on from the dash.
      if (item.chapterEnd !== null ? item.chapterEnd < item.chapter : item.verseEnd < item.verse) {
        all = all.slice(0, all.search(/[-–—]/)).trimEnd();
        TAIL_RE.lastIndex = t.index + all.length;
        item.verseEnd = item.verse;
        item.chapterEnd = null;
      }
      if (b === undefined) {
        CITE_END.lastIndex = TAIL_RE.lastIndex;
        if (!CITE_END.test(s)) break;
      }
      REF_AT.lastIndex = t.index + all.search(/\d/);
      if (REF_AT.test(s)) break;
      prev = { ...first, ...item, alt: null, text: all.replace(/^\s*[,;]\s*/, ''), index: t.index };
      out.push(prev);
      REF_RE.lastIndex = TAIL_RE.lastIndex;
    }
  }
  return out;
}

// "John 14:28", "1 Corinthians 15:3-4", "John 14-16", "Matthew 26:36-27:1".
function formatReference(ref) {
  const b = book(ref.book);
  const name = b ? b.name : ref.book;
  if (ref.verse === null || ref.verse === undefined) {
    return ref.chapterEnd ? `${name} ${ref.chapter}-${ref.chapterEnd}` : `${name} ${ref.chapter}`;
  }
  if (ref.chapterEnd) return `${name} ${ref.chapter}:${ref.verse}-${ref.chapterEnd}:${ref.verseEnd}`;
  if (ref.verseEnd && ref.verseEnd !== ref.verse) return `${name} ${ref.chapter}:${ref.verse}-${ref.verseEnd}`;
  return `${name} ${ref.chapter}:${ref.verse}`;
}

module.exports = { BOOKS, ONE_CHAPTER, bookId, book, normalizeName, parseReferences, formatReference };
