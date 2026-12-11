'use strict';

// Lookups over the resident bot's corpus index
// (src/residentBot/corpus/retrieve.js): verses across translations and
// Psalm numberings, writers on a verse, full-text search with filters, a
// passage with its neighbours, and the citation each result carries. Built
// from made-up texts through the real parsers.
//
//   node --test test/residentBotRetrieve.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { openCorpus, replaceSource } = require('../src/residentBot/corpus/store');
const { ADAPTERS } = require('../src/residentBot/corpus/adapters');
const { parseReferences } = require('../src/residentBot/corpus/refs');
const R = require('../src/residentBot/corpus/retrieve');

let n = 0;
function add(db, rel, adapter, text, extra = {}, rule = {}) {
  const res = ADAPTERS[adapter](text, { rel, rule: { match: '', ...rule } });
  replaceSource(db, {
    path: rel, shelf: rel.split('/')[0], title: res.header.title, source_line: res.header.sourceLine,
    class: 'ours', adapter, translation: res.translation || null, book: res.book || null,
    bytes: 1, mtime_ms: 1, sha256: `h${++n}`, ...extra,
  }, res.passages);
}

function build() {
  const db = openCorpus(':memory:');
  add(db, 'bible/A/John.md', 'scripture-book', '# John\n\n## Chapter 14\n**27** Peace I leave.\n**28** Greater than I.\n**29** Before it happens.\n', {}, { translation: 'A' });
  add(db, 'bible/B/John.md', 'scripture-book', '# John\n\n## Chapter 14\n**28** The other wording of greater.\n', {}, { translation: 'B' });
  add(db, 'bible/A/Psalms.md', 'scripture-book', '# Psalms\n\n## Chapter 23\n**1** The shepherd line, English numbering.\n', {}, { translation: 'A' });
  add(db, 'bible/G/Psalms.md', 'scripture-book', '# Psalms\n\n## Chapter 22\n**1** The shepherd line, Greek numbering.\n', { versification: 'lxx' }, { translation: 'G' });
  add(db, 'notes/John.md', 'verse-commentary', [
    '# John: notes', '', '## Chapter 14', '',
    '### 14:27-29', '', '**Wide Range** (500) · *Broad Work*', '', 'A wide note on peace and greatness.', '',
    '### 14:28', '', '**Late Writer** (900) · *Late Work* · [other side]', '', 'Later view of the Father being greater.', '',
    '**Early Writer** (200) · *Early Work, 2.28.8*', '', 'An early note on the Father being greater.', '',
    '### 14:29', '', '**Copy Writer** (300) · *Copied*', '', 'An early note on the Father being greater.',
  ].join('\n'), {}, { tagClasses: { witness: ['other side'] } });
  add(db, 'essays/chapter.md', 'prose', '# Chapter Talk\n\nIn John 14 the Lord speaks of going away and coming again.\n');
  add(db, 'essays/compare.md', 'prose', '# Comparisons\n\nCompare John 14:28 with John 10:30, John 1:1 and Phil 2:6 on the unity of the Godhead.\n');
  add(db, 'essays/greatness.md', 'prose', '# On Greatness\n\n*An essayist, 1900.*\n\n## The Saying\n\n[p. 7]\n\nThe saying in John 14:28 means the Father is the source.\n\n[p. 8]\n\nUnrelated shepherd talk.\n', {}, { maxChars: 60, minChars: 10 });
  add(db, 'play/guide.md', 'sectioned', '# Guide\n\n## Frame\nUse John 14:28 with care about greatness.\n## Weak spots\nDo not argue greatness this way.\n', { class: 'playbook' }, { sectionKinds: { 'weak spots': 'guard' } });
  return db;
}

test('a verse in every translation, with citations', () => {
  const db = build();
  const r = R.lookupVerse(db, { book: 'John', chapter: 14, verse: 28 });
  assert.deepEqual(r.map(t => [t.translation, t.verses.map(v => v.text)]), [
    ['A', ['Greater than I.']],
    ['B', ['The other wording of greater.']],
  ]);
  assert.equal(r[0].verses[0].citation, 'John 14:28 (A)');
  assert.deepEqual(R.lookupVerse(db, { book: 'John', chapter: 14, verse: 27, verseEnd: 29 }, { translations: ['A'] })[0].verses.map(v => v.ref.verse), [27, 28, 29]);
  assert.equal(R.lookupVerse(db, { book: 'John', chapter: 14, verse: null })[0].verses.length, 3, 'a whole chapter');
  assert.throws(() => R.lookupVerse(db, { book: 'Nope', chapter: 1 }), /unknown book/);
});

test('a psalm is found under either numbering and marked approximate across them', () => {
  const db = build();
  const r = R.lookupVerse(db, { book: 'Ps', chapter: 23, verse: 1 });
  assert.deepEqual(r.map(t => [t.translation, t.approx, t.verses[0].text]), [
    ['A', false, 'The shepherd line, English numbering.'],
    ['G', true, 'The shepherd line, Greek numbering.'],
  ]);
  assert.deepEqual(R.psalmToGreek(116, 10), { chapter: 115, verse: 1 });
  assert.deepEqual(R.psalmFromGreek(9, 22), { chapter: 10, verse: 1 });
  assert.deepEqual(R.psalmFromGreek(113, 1), { chapter: 114, verse: 1 });
  // Either side of every split and join.
  assert.deepEqual(R.psalmToGreek(9, 21), { chapter: 9, verse: 21 });
  assert.deepEqual(R.psalmToGreek(10, 1), { chapter: 9, verse: 22 });
  assert.deepEqual(R.psalmToGreek(114, 8), { chapter: 113, verse: 8 });
  assert.deepEqual(R.psalmToGreek(115, 1), { chapter: 113, verse: 9 });
  assert.deepEqual(R.psalmToGreek(116, 9), { chapter: 114, verse: 9 });
  assert.deepEqual(R.psalmToGreek(147, 11), { chapter: 146, verse: 11 });
  assert.deepEqual(R.psalmToGreek(147, 12), { chapter: 147, verse: 1 });
  assert.deepEqual(R.psalmFromGreek(113, 9), { chapter: 115, verse: 1 });
  assert.deepEqual(R.psalmFromGreek(114, 9), { chapter: 116, verse: 9 });
  assert.deepEqual(R.psalmFromGreek(115, 1), { chapter: 116, verse: 10 });
  assert.deepEqual(R.psalmFromGreek(146, 11), { chapter: 147, verse: 11 });
  assert.deepEqual(R.psalmFromGreek(147, 1), { chapter: 147, verse: 12 });
  // Round trips over several verses each side of every split, in both
  // directions, wherever the starting psalm has that verse.
  const lastHebrew = { 9: 21, 114: 8 };
  const lastGreek = { 114: 9, 146: 11 };
  const verses = [1, 2, 8, 9, 10, 11, 12, 13, 20, 21, 22, 23];
  for (let c = 1; c <= 150; c++) {
    for (const v of verses.filter(x => x <= (lastHebrew[c] || 99))) {
      const g = R.psalmToGreek(c, v);
      assert.deepEqual(R.psalmFromGreek(g.chapter, g.verse), { chapter: c, verse: v }, `psalm ${c}:${v}`);
    }
    for (const v of verses.filter(x => x <= (lastGreek[c] || 99))) {
      const h = R.psalmFromGreek(c, v);
      assert.deepEqual(R.psalmToGreek(h.chapter, h.verse), { chapter: c, verse: v }, `Greek psalm ${c}:${v}`);
    }
  }
});

// A psalter of made-up verses, each reading "<label> chapter:verse", with a
// title before verse 1 of the chapters in titles.
function psalter(label, chapters, titles = []) {
  const out = ['# Psalms', ''];
  for (const [c, n] of chapters) {
    out.push(`## Chapter ${c}`);
    if (titles.includes(c)) out.push(`*${label} title ${c}*`);
    for (let v = 1; v <= n; v++) out.push(`**${v}** ${label} ${c}:${v}`);
    out.push('');
  }
  return out.join('\n');
}
const span = (c, a, b) => Array.from({ length: b - a + 1 }, (_, i) => `${c}:${a + i}`);

test('a psalm that one numbering splits or joins comes back whole, and so does a range across the split', () => {
  const db = openCorpus(':memory:');
  add(db, 'bible/H/Psalms.md', 'scripture-book', psalter('he', [[9, 21], [10, 18], [113, 9], [114, 8], [115, 18], [116, 19], [146, 10], [147, 20]]), {}, { translation: 'H' });
  add(db, 'bible/G/Psalms.md', 'scripture-book', psalter('gk', [[9, 39], [112, 9], [113, 26], [114, 9], [115, 10], [145, 10], [146, 11], [147, 9]], [9]), { versification: 'lxx' }, { translation: 'G' });
  const verses = (ref, t) => {
    const r = R.lookupVerse(db, { book: 'Ps', ...ref }).find(x => x.translation === t);
    return r ? r.verses.map(v => v.text.split(' ')[1]) : [];
  };
  // Hebrew/English numbering asked, Greek found.
  assert.deepEqual(verses({ chapter: 116, verse: null }, 'G'), [...span(114, 1, 9), ...span(115, 1, 10)]);
  assert.deepEqual(verses({ chapter: 116, verse: 8, verseEnd: 12 }, 'G'), ['114:8', '114:9', '115:1', '115:2', '115:3']);
  assert.deepEqual(verses({ chapter: 147, verse: null }, 'G'), [...span(146, 1, 11), ...span(147, 1, 9)]);
  assert.deepEqual(verses({ chapter: 147, verse: 10, verseEnd: 14 }, 'G'), ['146:10', '146:11', '147:1', '147:2', '147:3']);
  assert.deepEqual(verses({ chapter: 9, verse: null }, 'G'), ['title', ...span(9, 1, 21)], 'a joined psalm gives only its own part, with the title');
  assert.deepEqual(verses({ chapter: 10, verse: null }, 'G'), span(9, 22, 39));
  assert.deepEqual(verses({ chapter: 114, verse: null }, 'G'), span(113, 1, 8));
  assert.deepEqual(verses({ chapter: 115, verse: null }, 'G'), span(113, 9, 26));
  assert.deepEqual(verses({ chapter: 9, verse: 20, verseEnd: 2, chapterEnd: 10 }, 'G'), ['9:20', '9:21', '9:22', '9:23']);
  assert.equal(R.lookupVerse(db, { book: 'Ps', chapter: 116, verse: 8, verseEnd: 12 }).find(x => x.translation === 'G').approx, true);
  // Greek numbering asked, Hebrew/English found.
  const lxx = { versification: 'lxx' };
  assert.deepEqual(verses({ chapter: 9, verse: null, ...lxx }, 'H'), [...span(9, 1, 21), ...span(10, 1, 18)]);
  assert.deepEqual(verses({ chapter: 9, verse: 20, verseEnd: 24, ...lxx }, 'H'), ['9:20', '9:21', '10:1', '10:2', '10:3']);
  assert.deepEqual(verses({ chapter: 113, verse: 1, verseEnd: 26, ...lxx }, 'H'), [...span(114, 1, 8), ...span(115, 1, 18)]);
  assert.deepEqual(verses({ chapter: 113, verse: null, ...lxx }, 'H'), [...span(114, 1, 8), ...span(115, 1, 18)]);
  assert.deepEqual(verses({ chapter: 114, verse: null, ...lxx }, 'H'), span(116, 1, 9));
  assert.deepEqual(verses({ chapter: 115, verse: null, ...lxx }, 'H'), span(116, 10, 19));
  assert.deepEqual(verses({ chapter: 146, verse: null, ...lxx }, 'H'), span(147, 1, 11));
  assert.deepEqual(verses({ chapter: 147, verse: null, ...lxx }, 'H'), span(147, 12, 20));
  assert.deepEqual(verses({ chapter: 9, verse: null, ...lxx }, 'G'), ['title', ...span(9, 1, 39)], 'its own numbering is not converted');
});

test('writers on a psalm are found in the numbering each source uses', () => {
  const db = build();
  add(db, 'notes/Psalms-greek.md', 'verse-commentary', [
    '# Psalms: Greek-numbered notes', '', '## Chapter 21', '', '### 21:1', '', '**Greek Writer** (350) · *Songs*', '', 'A note on the forsaken psalm.', '',
    '## Chapter 22', '', '### 22:1', '', '**Greek Writer** (350) · *Songs*', '', 'A note on the shepherd psalm.', '',
    '## Chapter 115', '', '### 115:1', '', '**Greek Writer** (350) · *Songs*', '', 'A note on the second half of the split psalm.',
  ].join('\n'), { versification: 'lxx' });
  add(db, 'notes/Psalms.md', 'verse-commentary', [
    '# Psalms: notes', '', '## Chapter 22', '', '### 22:1', '', '**Hebrew Writer** (1200) · *Psalms*', '', 'A note on the forsaken psalm, Hebrew numbering.',
  ].join('\n'));
  add(db, 'essays/greek-psalm.md', 'prose', '# Greek Essay\n\nThe shepherd psalm, Ps 22:1, as the Greek numbers it.\n', { versification: 'lxx' });
  const shepherd = R.commentaryOn(db, { book: 'Ps', chapter: 23, verse: 1 });
  assert.deepEqual(shepherd.excerpts.map(e => e.text), ['A note on the shepherd psalm.']);
  assert.equal(shepherd.excerpts[0].approx, true);
  assert.equal(shepherd.excerpts[0].citation, 'Greek Writer, Songs (350), on Psalms 22:1 (Greek numbering)');
  assert.deepEqual(shepherd.citedBy.map(p => p.source.path), ['essays/greek-psalm.md']);
  const forsaken = R.commentaryOn(db, { book: 'Ps', chapter: 22, verse: 1 });
  assert.deepEqual(forsaken.excerpts.map(e => [e.text, e.approx]), [['A note on the forsaken psalm.', true], ['A note on the forsaken psalm, Hebrew numbering.', false]]);
  assert.deepEqual(forsaken.citedBy, []);
  assert.deepEqual(R.commentaryOn(db, { book: 'Ps', chapter: 116, verse: 10 }).excerpts.map(e => e.text), ['A note on the second half of the split psalm.']);
  assert.deepEqual(R.commentaryOn(db, { book: 'Ps', chapter: 22, verse: 1, versification: 'lxx' }).excerpts.map(e => [e.text, e.approx]), [['A note on the shepherd psalm.', false]]);
});

test('references that cross chapters are looked up, and found when cited', () => {
  const db = openCorpus(':memory:');
  add(db, 'bible/A/Matthew.md', 'scripture-book', '# Matthew\n\n## Chapter 26\n**35** Before the garden.\n**36** Into the garden.\n**40** Found them sleeping.\n\n## Chapter 27\n**1** When morning came.\n**2** Bound and led away.\n', {}, { translation: 'A' });
  add(db, 'notes/Matthew.md', 'verse-commentary', [
    '# Matthew: notes', '', '## Chapter 26', '',
    '### 26:36', '', '**Garden Writer** (400) · *On the Garden*', '', 'A note on the garden.', '',
    '### 26:40', '', '**Garden Writer** (400) · *On the Garden*', '', 'A note on the sleepers.', '',
    '## Chapter 27', '', '### 27:2', '', '**Garden Writer** (400) · *On the Garden*', '', 'A note on the binding.',
  ].join('\n'));
  add(db, 'essays/night.md', 'prose', '# The Night\n\nThe whole night is told in Matt 26:36-27:1 without a break.\n');
  add(db, 'essays/discourse.md', 'prose', '# The Discourse\n\nThe farewell words of John 14-16 belong together.\n');
  add(db, 'essays/morning.md', 'prose', '# Morning\n\nThe binding in Matt 27:2 follows at once.\n');
  add(db, 'essays/sermon.md', 'prose', '# The Sermon\n\nRead Matt 5:3-6:3 at one sitting.\n');
  add(db, 'essays/blessing.md', 'prose', '# The Blessing\n\nThe first blessing, Matt 5:3, sets the tone.\n');
  const [night] = parseReferences('Matt 26:36-27:1');
  assert.deepEqual(R.lookupVerse(db, night)[0].verses.map(v => v.text), ['Into the garden.', 'Found them sleeping.', 'When morning came.']);
  assert.deepEqual(R.commentaryOn(db, night).excerpts.map(e => e.text), ['A note on the garden.', 'A note on the sleepers.']);
  assert.deepEqual(R.lookupVerse(db, { book: 'Matt', chapter: 26, verse: null, chapterEnd: 27 })[0].verses.length, 5, 'a span of whole chapters');
  const citing = ref => R.commentaryOn(db, ref).citedBy.map(p => p.source.path);
  assert.deepEqual(citing({ book: 'Matt', chapter: 26, verse: 36 }), ['essays/night.md']);
  assert.deepEqual(citing({ book: 'Matt', chapter: 26, verse: 40 }), ['essays/night.md']);
  assert.deepEqual(citing({ book: 'Matt', chapter: 27, verse: 1 }), ['essays/night.md']);
  assert.deepEqual(citing({ book: 'Matt', chapter: 27, verse: 2 }), ['essays/morning.md']);
  assert.deepEqual(citing({ book: 'Matt', chapter: 26, verse: 35 }), []);
  assert.deepEqual(citing({ book: 'Matt', chapter: 26, verse: 30, verseEnd: 37 }), ['essays/night.md']);
  assert.deepEqual(citing({ book: 'Matt', chapter: 27, verse: null }), ['essays/morning.md', 'essays/night.md']);
  assert.deepEqual(citing(night), ['essays/night.md']);
  assert.deepEqual(citing({ book: 'Matt', chapter: 5, verse: 3 }), ['essays/blessing.md', 'essays/sermon.md'],
    'a span across chapters is a range, even where its two verse numbers match');
  assert.deepEqual(citing({ book: 'John', chapter: 15, verse: 1 }), ['essays/discourse.md']);
  assert.deepEqual(citing({ book: 'John', chapter: 16, verse: null }), ['essays/discourse.md']);
  assert.deepEqual(citing({ book: 'John', chapter: 13, verse: 38 }), []);
  assert.deepEqual(citing({ book: 'John', chapter: 17, verse: 1 }), []);
  assert.deepEqual(citing(parseReferences('John 13:38-14:1')[0]), ['essays/discourse.md']);
});

test('a long span of chapters is cut at 151 and queried as one range, in either Psalm numbering', () => {
  const db = openCorpus(':memory:');
  add(db, 'bible/A/John.md', 'scripture-book', '# John\n\n## Chapter 1\n**1** In the start.\n\n## Chapter 2\n**1** On the third day.\n\n## Chapter 21\n**25** Many other things.\n', {}, { translation: 'A' });
  add(db, 'bible/H/Psalms.md', 'scripture-book', psalter('he', [[1, 2], [116, 19], [150, 6]]), {}, { translation: 'H' });
  add(db, 'bible/G/Psalms.md', 'scripture-book', psalter('gk', [[1, 2], [115, 10], [150, 6], [151, 7]]), { versification: 'lxx' }, { translation: 'G' });
  add(db, 'notes/John.md', 'verse-commentary', ['# John: notes', '', '## Chapter 21', '', '### 21:25', '', '**Last Writer** (500) · *Endings*', '', 'A note on the last verse.'].join('\n'));
  add(db, 'notes/Psalms-greek.md', 'verse-commentary', ['# Psalms: Greek-numbered notes', '', '## Chapter 115', '', '### 115:1', '', '**Greek Writer** (350) · *Songs*', '', 'A note on the second half of the split psalm.'].join('\n'), { versification: 'lxx' });
  add(db, 'essays/end.md', 'prose', '# The End\n\nThe closing words in John 21:25 look back on all of it.\n');
  // As parseReferences reads "John 1-999" and "Ps 1-999".
  const john = { book: 'John', chapter: 1, verse: null, verseEnd: null, chapterEnd: 999 };
  const psalms = { book: 'Ps', chapter: 1, verse: null, verseEnd: null, chapterEnd: 999 };
  assert.deepEqual(R.inVersification(john, null).segments, [
    { chapter: 1, verse: null, verseEnd: null },
    { chapter: 2, chapterEnd: 150, verse: null, verseEnd: null },
    { chapter: 151, verse: null, verseEnd: null },
  ], 'the chapters between are one range, and the span stops at 151');
  assert.deepEqual(R.inVersification({ ...john, verse: 5, verseEnd: 3 }, null).segments.at(-1), { chapter: 151, verse: null, verseEnd: null },
    'a cut span keeps all of its last chapter');
  assert.ok(R.inVersification(psalms, 'lxx').segments.length <= 5, 'the other numbering adds only the pieces its splits need');
  assert.deepEqual(R.lookupVerse(db, john)[0].verses.map(v => v.text), ['In the start.', 'On the third day.', 'Many other things.']);
  const onJohn = R.commentaryOn(db, john);
  assert.deepEqual(onJohn.excerpts.map(e => e.text), ['A note on the last verse.']);
  assert.deepEqual(onJohn.citedBy.map(p => p.source.path), ['essays/end.md']);
  assert.deepEqual(R.lookupVerse(db, psalms).map(t => [t.translation, t.verses.length]), [['G', 2 + 10 + 6 + 7], ['H', 2 + 19 + 6]]);
  assert.deepEqual(R.commentaryOn(db, psalms).excerpts.map(e => e.text), ['A note on the second half of the split psalm.']);
  assert.deepEqual(R.commentaryOn(db, { ...psalms, versification: 'lxx' }).excerpts.map(e => e.text), ['A note on the second half of the split psalm.']);
});

test('filters and copies never starve the writers who cite a verse', () => {
  const db = openCorpus(':memory:');
  const sermon = { kind: 'prose', text: 'A sermon on John 3:16.', tags: ['draft'], refs: [{ book: 'John', chapter: 3, verse: 16, verseEnd: 16 }] };
  const source = (p, cls, passages) => replaceSource(db, { path: p, shelf: p.split('/')[0], title: p, class: cls, adapter: 'prose', bytes: 1, mtime_ms: 1, sha256: p }, passages);
  // One text filed many times over, in two sources, all ranking first.
  source('sermons/a.md', 'ours', Array.from({ length: 501 }, () => sermon));
  source('sermons/b.md', 'ours', [sermon]);
  source('tracts/t.md', 'witness', [{ kind: 'prose', text: 'A tract on John 3:16 and John 1:1.', refs: [{ book: 'John', chapter: 3, verse: 16, verseEnd: 16 }, { book: 'John', chapter: 1, verse: 1, verseEnd: 1 }] }]);
  const ref = { book: 'John', chapter: 3, verse: 16 };
  assert.deepEqual(R.commentaryOn(db, ref).citedBy.map(p => p.source.path), ['sermons/a.md', 'tracts/t.md'], 'copies come back once');
  assert.deepEqual(R.commentaryOn(db, ref, { classes: ['witness'] }).citedBy.map(p => p.source.path), ['tracts/t.md']);
  assert.deepEqual(R.commentaryOn(db, ref, { excludeTags: ['draft'] }).citedBy.map(p => p.source.path), ['tracts/t.md']);
});

test('writers on a verse: exact headings first, by date, copies once, classes and tags filter', () => {
  const db = build();
  const r = R.commentaryOn(db, { book: 'John', chapter: 14, verse: 28 });
  assert.deepEqual(r.excerpts.map(e => e.author), ['Early Writer', 'Late Writer', 'Wide Range']);
  assert.equal(r.excerpts[0].citation, 'Early Writer, Early Work, 2.28.8 (200), on John 14:28');
  assert.equal(r.excerpts[1].class, 'witness');
  assert.deepEqual(r.citedBy.map(p => p.source.path), ['essays/greatness.md', 'play/guide.md', 'essays/compare.md', 'essays/chapter.md'],
    'guards are left out; a passage citing one verse before one citing four, and naming the verse before naming only its chapter');
  const ours = R.commentaryOn(db, { book: 'John', chapter: 14, verse: 28 }, { classes: ['ours'] });
  assert.deepEqual(ours.excerpts.map(e => e.author), ['Early Writer', 'Wide Range']);
  assert.deepEqual(R.commentaryOn(db, { book: 'John', chapter: 14, verse: 28 }, { excludeTags: ['other'] }).excerpts.map(e => e.author), ['Early Writer', 'Wide Range']);
  const v29 = R.commentaryOn(db, { book: 'John', chapter: 14, verse: 29 });
  assert.deepEqual(v29.excerpts.map(e => e.author), ['Copy Writer', 'Wide Range']);
  // Asked for both verses, the copied text comes back once, at its best place.
  const both = R.commentaryOn(db, { book: 'John', chapter: 14, verse: 28, verseEnd: 29 });
  assert.deepEqual(both.excerpts.map(e => e.author), ['Early Writer', 'Late Writer', 'Wide Range']);
});

test('search ranks, filters, quotes phrases and hides guards unless asked', () => {
  const db = build();
  const hits = R.search(db, 'Father greater');
  assert.ok(hits.length >= 2);
  assert.equal(new Set(hits.map(h => h.text)).size, hits.length, 'copies come back once');
  assert.ok(hits.every(h => /«/.test(h.snippet)));
  assert.deepEqual(R.search(db, 'care').map(h => h.kind), ['section']);
  assert.deepEqual(R.search(db, 'argue'), [], 'guards are hidden');
  assert.deepEqual(R.search(db, 'argue', { kinds: ['guard'] }).map(h => h.kind), ['guard']);
  assert.deepEqual(R.search(db, 'greater', { shelves: ['bible'] }).map(h => h.source.translation).sort(), ['A', 'B']);
  assert.deepEqual(R.search(db, 'greater', { classes: ['witness'] }).map(h => h.author), ['Late Writer']);
  assert.equal(R.search(db, '"Father is the source"').length, 1);
  assert.equal(R.search(db, '"source is the Father"').length, 0);
  assert.equal(R.search(db, 'shepherd zebra').length, 0);
  assert.ok(R.search(db, 'shepherd zebra', { any: true }).length >= 3);
  assert.deepEqual(R.search(db, '   '), []);
  assert.doesNotThrow(() => R.search(db, 'AND OR NOT ( " * :'), 'FTS syntax in a query is taken as words');
});

test('search takes quoted parts as phrases and the rest as words, and survives control characters', () => {
  const db = build();
  const plain = R.search(db, 'Father greater').length;
  assert.ok(plain >= 2);
  assert.equal(R.search(db, '"Father" "greater"').length, plain, 'each quoted part is its own phrase');
  assert.equal(R.search(db, '"Father being" greater').length, plain);
  assert.equal(R.search(db, '"being Father" greater').length, 0);
  assert.equal(R.search(db, 'Father\u0000greater').length, plain, 'a NUL is a space');
  assert.deepEqual(R.search(db, '\u0000'), []);
  assert.doesNotThrow(() => R.search(db, '"a\u0000"'));
  assert.doesNotThrow(() => R.search(db, 'Father\u0001\u001b[0m greater'));
});

test('search keeps long queries cheap: distinct terms, a cap, and no prefix on one-letter words', () => {
  const db = build();
  const words = Array.from({ length: 30 }, (_, i) => `zq${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}word`);
  add(db, 'essays/words.md', 'prose', `# Word List\n\n${words.slice(0, 24).join(' ')}\n`);
  assert.equal(R.search(db, words.join(' ')).length, 1, 'only the first 24 terms count');
  assert.equal(R.search(db, `${'shepherd '.repeat(30)}line`).length, 2, 'a repeated word counts once');
  assert.ok(R.search(db, `shepherd${' '.repeat(600)}zebra`).length >= 3, 'only the first 500 characters count');
  assert.equal(R.search(db, 'g').length, 0, 'a one-letter word is not a prefix');
  assert.equal(R.search(db, 'e\u0301').length, 0, 'nor is one letter written with a combining accent');
  assert.ok(R.search(db, 'gr').length >= 2, 'a two-letter word is');
  add(db, 'essays/songs.md', 'prose', '# Songs\n\nIn Psalm 23 the shepherd leads.\n');
  assert.deepEqual(R.search(db, 'Ps 23').map(h => h.source.path), ['essays/songs.md'], 'an abbreviation finds the word it shortens');
});

// One text filed under copies verses, which ranks first for "Word eternal",
// and five other passages that match it less well.
function filedMany(copies) {
  const db = openCorpus(':memory:');
  const lines = ['# Essay: notes', '', '## Chapter 1', ''];
  for (let v = 1; v <= copies; v++) lines.push(`### 1:${v}`, '', '**Essay Writer** (400) · *An Essay*', '', 'Word eternal. Word eternal. Word eternal.', '');
  add(db, 'notes/John.md', 'verse-commentary', lines.join('\n'), {}, { book: 'John' });
  for (let i = 1; i <= 5; i++) add(db, `essays/e${i}.md`, 'prose', `# Essay ${i}\n\nIn a long passage of many other words, number ${i}, the Word is said to be eternal at the end.\n`);
  return db;
}

test('search fills its limit with distinct texts when one text is filed many times', () => {
  const db = filedMany(12);
  for (const limit of [3, 4, 6]) {
    const hits = R.search(db, 'Word eternal', { limit });
    assert.equal(hits.length, limit, `limit ${limit}`);
    assert.equal(new Set(hits.map(h => h.text)).size, limit);
  }
});

test('search reads on past a first page that holds only copies of one text', () => {
  // 40 copies fill the 30 rows search reads first at these limits.
  const db = filedMany(40);
  for (const limit of [3, 6]) {
    const hits = R.search(db, 'Word eternal', { limit });
    assert.equal(hits.length, limit, `limit ${limit}`);
    assert.equal(new Set(hits.map(h => h.text)).size, limit);
  }
});

test('a passage with its neighbours, and prose citations with pages', () => {
  const db = build();
  const [hit] = R.search(db, 'source', { shelves: ['essays'] });
  assert.equal(hit.citation, 'On Greatness, The Saying, p. 7');
  const g = R.getPassage(db, hit.id, { context: 2 });
  assert.equal(g.passage.id, hit.id);
  assert.deepEqual(g.after.map(p => p.text), ['Unrelated shepherd talk.']);
  assert.equal(g.after[0].locator, 'p. 8');
  assert.equal(g.sourceLine, 'An essayist, 1900.');
  assert.equal(R.getPassage(db, 999999), null);
});

test('sources by shelf, class and title words', () => {
  const db = build();
  assert.deepEqual(R.listSources(db, { shelf: 'bible' }).map(s => s.path), ['bible/A/John.md', 'bible/A/Psalms.md', 'bible/B/John.md', 'bible/G/Psalms.md']);
  assert.deepEqual(R.listSources(db, { shelf: 'bible/A' }).map(s => s.path), ['bible/A/John.md', 'bible/A/Psalms.md']);
  assert.deepEqual(R.listSources(db, { cls: 'playbook' }).map(s => s.path), ['play/guide.md']);
  assert.deepEqual(R.listSources(db, { query: 'essayist' }).map(s => s.path), ['essays/greatness.md']);
  assert.deepEqual(R.listSources(db, { query: '100%_' }), [], 'LIKE wildcards are taken literally');
});
