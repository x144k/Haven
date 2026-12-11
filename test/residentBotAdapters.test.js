'use strict';

// The parsers that cut a Markdown source into corpus passages
// (src/residentBot/corpus/adapters.js), on small made-up texts that use each
// layout: Scripture books one verse to a line or several to a paragraph,
// excerpts filed by verse, sectioned notes and paged prose.
//
//   node --test test/residentBotAdapters.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { ADAPTERS, readHeader, chunk, citedRefs, splitTags, lines } = require('../src/residentBot/corpus/adapters');

const run = (name, text, rel, rule = {}) => ADAPTERS[name](text, { rel, rule: { match: '', ...rule } });
const pick = (ps, ...keys) => ps.map(p => Object.fromEntries(keys.map(k => [k, p[k] ?? null])));

test('the header gives the title and the italic source line', () => {
  const h = readHeader(lines('\n# A Title\n\n*Source line, 1900.*\n\n*Second italic paragraph.*\n\nBody.\n'));
  assert.equal(h.title, 'A Title');
  assert.equal(h.sourceLine, 'Source line, 1900. Second italic paragraph.');
  assert.equal(lines('\n# A Title\n\n*Source line, 1900.*\n\n*Second italic paragraph.*\n\nBody.\n')[h.start], 'Body.');
  const bold = readHeader(lines('# T\n\n**1** a verse, not a source line\n'));
  assert.equal(bold.sourceLine, null);
});

test('headers behind front matter or a comment, in underscores, quoted or over several lines', () => {
  const a = readHeader(lines('---\nid: 1\n---\n# Front\n\n> _Quoted source,\nsecond line._\n\nBody'));
  assert.deepEqual([a.title, a.sourceLine], ['Front', 'Quoted source, second line.']);
  const b = readHeader(lines('<!-- Source: a site,\n2020 -->\n# Commented\n\nBody'));
  assert.deepEqual([b.title, b.sourceLine], ['Commented', 'Source: a site, 2020']);
  const c = readHeader(lines('# List\n\n* a bullet, not a source line\n'));
  assert.equal(c.sourceLine, null);
});

test('only a wholly italic paragraph is a source line; body text keeps its first lines', () => {
  const opening = '# Essay\n\n*Grace* is the theme of the letter, and the writer calls it *favour*\nin every greeting.\n\nMore.\n';
  const a = readHeader(lines(opening));
  assert.deepEqual([a.sourceLine, a.start], [null, 2]);
  assert.match(run('prose', opening, 'e.md').passages[0].text, /^\*Grace\* is the theme/);
  const bullets = readHeader(lines('# Notes\n\n* first point about faith\n* second point about *grace*\n\n## Next\nmore\n'));
  assert.deepEqual([bullets.sourceLine, bullets.start], [null, 2]);
  const runOn = readHeader(lines('# T\n\n*An italic opening phrase*\nand the sentence goes on.\n'));
  assert.deepEqual([runOn.sourceLine, runOn.start], [null, 2]);
  const kept = readHeader(lines('# T\n*Source, 1900.*\n## Chapter 1\n'));
  assert.deepEqual([kept.sourceLine, kept.start], ['Source, 1900.', 2], 'a heading ends the paragraph');
});

test('a source line may hold several spans, and text right under it stays in the body', () => {
  const direct = '# Psalms\n*Public domain translation.*\nIntro text here.\n';
  const a = readHeader(lines(direct));
  assert.deepEqual([a.sourceLine, a.start], ['Public domain translation.', 2]);
  assert.equal(run('prose', direct, 'p.md').passages[0].text, 'Intro text here.');
  const ruled = readHeader(lines('# Psalms\n*Public domain\ntranslation.*\n---\nIntro text here.\n'));
  assert.deepEqual([ruled.sourceLine, ruled.start], ['Public domain translation.', 3], 'a rule after it is not part of it');
  const under = readHeader(lines('# T\n\n_Public domain translation._\nIntro text here.\n'));
  assert.deepEqual([under.sourceLine, under.start], ['Public domain translation.', 3]);
  assert.match(readHeader(lines('# T\n\n*Translated by A. Writer* —\n*public domain*\n\nBody\n')).sourceLine, /^Translated by A\. Writer.* — .*public domain$/);
  assert.equal(readHeader(lines('# T\n\n*From *The Old Book* (1900), public domain.*\n\nBody\n')).sourceLine, 'From *The Old Book* (1900), public domain.');
  const theme = readHeader(lines('# T\n\n*Grace* is the theme of the letter, called *charis*\nIn every greeting.\n'));
  assert.deepEqual([theme.sourceLine, theme.start], [null, 2], 'a span closing before a lowercase word is body text');
  const wrapped = readHeader(lines('# T\n*Translated from the old tongue\nby A. Writer, public domain.*\nIntro text here.\n'));
  assert.deepEqual([wrapped.sourceLine, wrapped.start], ['Translated from the old tongue by A. Writer, public domain.', 3], 'a wrapped source line with the body right under it');
  assert.equal(readHeader(lines('# T\n*Source: The Old Book, from\n[An Archive](https://example.org/x), public domain.*\n\nBody.')).sourceLine,
    'Source: The Old Book, from [An Archive](https://example.org/x), public domain.', 'a link line is not a page marker');
  assert.equal(readHeader(lines('# T\n*From the Old Book,\n#2 in the series, public domain.*\n\nBody')).sourceLine, 'From the Old Book, #2 in the series, public domain.');
  const eaten = readHeader(lines('# T\n*Public domain translation.*\nThe opening words\nare about *charis*\n\nMore.'));
  assert.deepEqual([eaten.sourceLine, eaten.start], ['Public domain translation.', 2], 'body lines ending in an italic word stay in the body');
});

test('text is normalised: NFC, no soft hyphens, tabs or control characters', () => {
  const [l] = lines('Cafe\u0301 bro\u00ADken\f be\u0002cause\tthen\u0007\u0085');
  assert.equal(l, 'Caf\u00e9 broken because then');
});

test('lines that keep coming right after page markers are running heads', () => {
  const page = n => `[p. ${n}]\n\nVOLUME 1 > BOOK 1: FAITH\n\nText of page ${n} runs on¬\nward.\n`;
  const r = run('prose', `# Hadith\n\n${[1, 2, 3].map(page).join('\n')}\nVOLUME 1 > BOOK 1: FAITH\n`, 'h.md', { pageDebris: true });
  const text = r.passages.map(p => p.text).join('\n');
  assert.doesNotMatch(text.replace(/\nVOLUME 1 > BOOK 1: FAITH$/, ''), /VOLUME 1/, 'dropped after markers');
  assert.match(text, /VOLUME 1 > BOOK 1: FAITH$/, 'kept where it is not after a marker');
  assert.match(text, /runs onward\./, 'a ¬ break is mended');
});

test('startAt and stopAt trim front and back matter', () => {
  const r = run('prose', '# Book\n\nPublisher blurb.\n\n## Chapter 1\nReal text.\n\n## Index\nAardvark, 4\n', 'b.md', { startAt: '^## Chapter 1', stopAt: '^## Index' });
  assert.deepEqual(r.passages.map(p => p.text), ['Real text.']);
});

test('prose mends broken words and drops page furniture when asked', () => {
  const text = '# Scan\n\n[p. 1]\n\n12 THE OLD BOOK\n\nThe first para-\ngraph runs well-\nKnown lines.\n\n14\n\n[p. 2]\n\nTHE OLD BOOK 15\n\nSecond page.\n';
  const r = run('prose', text, 's.md', { pageDebris: true });
  assert.deepEqual(r.passages.map(p => [p.locator, p.text]), [['pp. 1-2', 'The first paragraph runs well- Known lines.\n\nSecond page.']]);
  const kept = run('prose', text, 's.md', { dehyphenate: false });
  assert.match(kept.passages[0].text, /^12 THE OLD BOOK\n\nThe first para- graph/);
});

test('a numbered line after a marker stays unless its text repeats after markers', () => {
  const text = '# Scan\n\n[p. 1]\n\nThe elders met in the hall in the year 1325\nand settled the matter.\n\n[p. 2]\n\nCHAPTER 12\n\nThe next chapter begins.\n';
  const r = run('prose', text, 's.md', { pageDebris: true });
  assert.equal(r.passages.map(p => p.text).join('\n\n'),
    'The elders met in the hall in the year 1325 and settled the matter.\n\nCHAPTER 12\n\nThe next chapter begins.');
});

test('a heading that opens with a division word stays after page markers; repeated, only its first copy', () => {
  const page = (n, head) => `[p. ${n}]\n\n${head}\n\nWords on page ${n} of the book.\n`;
  const heads = ['CHAPTER 1', 'CHAPTER 2', 'CHAPTER 3', 'Lecture IV. On Rest', 'Lecture IV. On Rest', 'Lecture IV. On Rest', '12 THE OLD BOOK', 'THE OLD BOOK 13'];
  const r = run('prose', `# B\n\n${heads.map((h, i) => page(i + 1, h)).join('\n')}`, 'b.md', { pageDebris: true });
  const text = r.passages.map(p => p.text).join('\n\n');
  assert.deepEqual(text.split('\n\n').filter(l => !l.startsWith('Words')), heads.slice(0, 4));
  const titled = run('prose', `# B\n\n${['Book of Hours 25', 'Book of Hours 26', 'Book of Hours 27'].map((h, i) => page(i + 1, h)).join('\n')}`, 'b.md', { pageDebris: true });
  assert.doesNotMatch(titled.passages.map(p => p.text).join('\n'), /Book of Hours/, 'a division word with no number after it is a running head');
});

test('page markers in a dropped section or on a heading line still move the page', () => {
  const para = c => `${c} `.repeat(40).trim();
  const contents = run('prose', `# B\n\n## Contents\n\n[p. v]\n\nChapter 1 ... 1\n\n[p. 1]\n\n## Chapter 1\n\n${para('a')}\n\n[p. 2]\n\n${para('b')} Two.\n`, 'b.md', { dropSections: ['contents'] });
  assert.deepEqual(pick(contents.passages, 'heading', 'locator'), [{ heading: 'Chapter 1', locator: 'pp. 1-2' }]);
  const onHeading = run('prose', `# B\n\n[p. 14]\n\n${para('x')}\n\n## [p. 15] Chapter Two\n\n${para('y')} Two.\n`, 'b.md');
  assert.deepEqual(pick(onHeading.passages, 'heading', 'locator'), [{ heading: null, locator: 'p. 14' }, { heading: 'Chapter Two', locator: 'p. 15' }]);
});

test('each prose paragraph keeps the headings it was written under', () => {
  const text = [
    '# B', '', '## Part', '', 'Para A, written under the part heading alone.', '',
    '#### Sub', '', 'Para B, written under the sub-heading.', '',
    '## Next', '', 'Para C, before the appendix heading here.', '', '#### Appendix', 'dropped',
  ].join('\n');
  const r = run('prose', text, 'b.md', { maxChars: 50, minChars: 0, dropSections: ['appendix'] });
  assert.deepEqual(pick(r.passages, 'heading', 'text'), [
    { heading: 'Part', text: 'Para A, written under the part heading alone.' },
    { heading: 'Part › Sub', text: 'Para B, written under the sub-heading.' },
    { heading: 'Next', text: 'Para C, before the appendix heading here.' },
  ]);
});

test('a heading line with a long run of spaces is read in linear time', () => {
  const gap = ' '.repeat(3000);
  const started = Date.now();
  const s = run('sectioned', `# T\n\n## Contents${gap}Page\ntext\n`, 's.md');
  const p = run('prose', `# T\n\n## Contents${gap}Page ##\n\ntext\n`, 'p.md', { minChars: 0 });
  const h = readHeader(lines(`# A${gap}b\n`));
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.equal(s.passages[0].heading, `Contents${gap}Page`);
  assert.equal(p.passages[0].heading, `Contents${gap}Page`);
  assert.equal(h.title, `A${gap}b`);
});

test('transcripts gather timed lines by words or seconds', () => {
  const text = '# A Talk\n\n*Captions.*\n\nstray\n[00:01] hello there\n[00:30] more words\ncontinued, see John 3:16\n[01:45] after a gap\n[1:02:03] much later\n';
  const r = run('transcript', text, 't.md', { chunkSeconds: 60 });
  assert.deepEqual(r.passages.map(p => [p.locator, p.text]), [
    ['0:01–1:45', 'hello there more words continued, see John 3:16'],
    ['1:45–1:02:03', 'after a gap'],
    ['1:02:03–1:02:03', 'much later'],
  ]);
  assert.equal(r.passages[0].heading, 'A Talk');
  assert.deepEqual(r.passages[0].refs, [{ book: 'John', chapter: 3, verse: 16, verseEnd: 16 }]);
  assert.match(r.warnings[0], /1 line\(s\) before the first timestamp/);
  const untimed = run('transcript', '# Notes\n\nNo times here at all.\n', 't.md');
  assert.deepEqual(untimed.passages.map(p => [p.kind, p.text]), [['prose', 'No times here at all.']]);
  assert.match(untimed.warnings[0], /read as prose/);
  const byWords = run('transcript', '[0:00] one two three\n[0:05] four five six\n[0:10] seven\n', 't.md', { chunkWords: 3 });
  assert.equal(byWords.passages.length, 3);
});

test('a talk past 99 minutes keeps its times', () => {
  const r = run('transcript', '[99:50] near the end\n[100:10] words after the hundredth minute\n[115:00] much later words\n', 't.md');
  assert.deepEqual(r.passages.map(p => [p.locator, p.text]), [
    ['1:39:50–1:55:00', 'near the end words after the hundredth minute'],
    ['1:55:00–1:55:00', 'much later words'],
  ]);
});

test('a sectioned lexicon makes one entry per heading', () => {
  const r = run('sectioned', '# Lexicon\n\n## G0001 alpha (a): first\nMeaning one.\n## G0002 beta (b): second\nMeaning two.\n', 'lex.md', { levels: [2], kind: 'entry' });
  assert.deepEqual(r.passages.map(p => [p.kind, p.heading]), [['entry', 'G0001 alpha (a): first'], ['entry', 'G0002 beta (b): second']]);
});

test('a section takes the kind of its parent, not of the sibling before it', () => {
  const r = run('sectioned', '# T\n\n## Arguments\nintro\n### Weak spots\nbad one\n### Strong points\ngood one\n', 's.md', { sectionKinds: { 'weak spots': 'guard' } });
  assert.deepEqual(pick(r.passages, 'kind', 'heading'), [
    { kind: 'section', heading: 'Arguments' },
    { kind: 'guard', heading: 'Arguments › Weak spots' },
    { kind: 'section', heading: 'Arguments › Strong points' },
  ]);
});

test('scripture, one verse to a line, with a title, notes and an absent verse', () => {
  const text = [
    '# Psalms', '', '*A made-up translation.*', '',
    '## Chapter 3', '', '*A song for the road.*', '',
    '**1** First line', '**2** Second line', '**3** -', '**4** *(verse absent in this edition)*',
    '**5** Fifth', '', '*Textual notes:*', '', '- 3:2 — Or "path".', '',
    '## Chapter 4', '**1** Again.', '*Subscription:* Written at sea.',
  ].join('\n');
  const r = run('scripture-book', text, 'bible/X/Psalms.md', { translation: 'X' });
  assert.equal(r.book, 'Ps');
  assert.equal(r.translation, 'X');
  assert.deepEqual(pick(r.passages, 'kind', 'chapter', 'verse', 'text'), [
    { kind: 'title', chapter: 3, verse: 0, text: 'A song for the road.' },
    { kind: 'verse', chapter: 3, verse: 1, text: 'First line' },
    { kind: 'verse', chapter: 3, verse: 2, text: 'Second line' },
    { kind: 'verse', chapter: 3, verse: 5, text: 'Fifth' },
    { kind: 'note', chapter: 3, verse: 2, text: 'Or "path".' },
    { kind: 'verse', chapter: 4, verse: 1, text: 'Again.' },
    { kind: 'subscription', chapter: 4, verse: null, text: 'Written at sea.' },
  ]);
});

test('scripture in paragraphs: several markers to a line, stubs, lost and lettered verses', () => {
  const text = [
    '# 3 Kingdoms', '', '*Another made-up translation.*', '',
    '## Chapter ?', '', '## Chapter 2', '',
    'Lost marker text. **2** Two, **3** three, **35** and more. **35** lettered',
    'carried over a line break. **36** after.',
  ].join('\n');
  const asTitle = run('scripture-book', text, 'G/3_Kingdoms_1_Kings.md');
  assert.equal(asTitle.book, '1Kgs', 'a file name with extra words falls back to the title');
  assert.equal(asTitle.passages[0].kind, 'title');
  const r = run('scripture-book', text, 'G/3_Kingdoms_1_Kings.md', { unmarkedStart: 'verse1' });
  assert.deepEqual(pick(r.passages, 'verse', 'locator', 'text'), [
    { verse: 1, locator: null, text: 'Lost marker text.' },
    { verse: 2, locator: null, text: 'Two,' },
    { verse: 3, locator: null, text: 'three,' },
    { verse: 35, locator: null, text: 'and more.' },
    { verse: 35, locator: '35a', text: 'lettered carried over a line break.' },
    { verse: 36, locator: null, text: 'after.' },
  ]);
  assert.ok(r.warnings.some(w => /lettered/.test(w)));
});

test('scripture: a file whose book cannot be told is reported, not guessed', () => {
  const r = run('scripture-book', '# Odds\n\n## Chapter 1\n**1** x\n', 'bible/Odds_and_Ends.md');
  assert.deepEqual(r.passages, []);
  assert.match(r.warnings[0], /no book matches/);
  assert.equal(run('scripture-book', '# Odds\n\n## Chapter 1\n**1** x\n', 'bible/Odds_and_Ends.md', { book: 'Wisdom' }).book, 'Wis');
});

test('the title beats a book found by dropping words from the file name, and a guess is reported', () => {
  const titled = run('verse-notes', '# Romans\n\n## Chapter 3\n**23** x\n', 'c/Mark_Writer_Romans.md');
  assert.equal(titled.book, 'Rom');
  assert.deepEqual(titled.warnings, []);
  const guessed = run('scripture-book', '# The Seven\n\n## Chapter 1\n**1** x\n', 'apoc/Acts_of_the_Seven.md');
  assert.equal(guessed.book, 'Acts');
  assert.ok(guessed.warnings.some(w => /book Acts read from the start of "Acts_of_the_Seven\.md"/.test(w)), guessed.warnings.join('; '));
  assert.deepEqual(run('scripture-book', '# X\n\n## Chapter 1\n**1** x\n', 'b/1_John.md').warnings, [], 'a whole file name needs no warning');
});

test('scripture: a bare marker takes the text below it, and only an empty one is absent', () => {
  const wrapped = run('scripture-book', '# John\n## Chapter 1\n**1** In the start was the word. **2**\nThe same was there. **3** **4** All things.\n', 'b/John.md');
  assert.deepEqual(pick(wrapped.passages, 'verse', 'text'), [
    { verse: 1, text: 'In the start was the word.' },
    { verse: 2, text: 'The same was there.' },
    { verse: 4, text: 'All things.' },
  ]);
  assert.deepEqual(wrapped.warnings, []);
  const notes = run('verse-notes', '# Romans\n## Chapter 3\n\n**23**\n\nThe writer sums up the argument here.\n\n**24**\n\nFreely given.\n', 'c/Romans.md');
  assert.deepEqual(pick(notes.passages, 'kind', 'verse', 'text'), [
    { kind: 'excerpt', verse: 23, text: 'The writer sums up the argument here.' },
    { kind: 'excerpt', verse: 24, text: 'Freely given.' },
  ]);
});

test('scripture: an italic line under a verse belongs to it; a short one before a marker is a label', () => {
  const ps = run('scripture-book', '# Psalms\n## Chapter 3\n**4** I called out\nand was answered.\n*Pause.*\n**5** I lay down.\n\n*A New Section*\n\n**6** I woke.\n', 'b/Psalms.md');
  assert.deepEqual(pick(ps.passages, 'verse', 'text'), [
    { verse: 4, text: 'I called out and was answered. *Pause.*' },
    { verse: 5, text: 'I lay down.' },
    { verse: 6, text: 'I woke.' },
  ]);
  const supplied = run('scripture-book', '# Genesis\n## Chapter 1\n**10** And the land was named, and the gathering\n*of the* waters was named sea, and *it was*\ngood.\n', 'b/Genesis.md');
  assert.equal(supplied.passages[0].text, 'And the land was named, and the gathering *of the* waters was named sea, and *it was* good.');
  const quoted = run('verse-notes', '# Romans\n## Chapter 3\n\n**23** The writer sums up.\n\n*All have fallen short.*\n\nThis is the verdict.\n', 'c/Romans.md');
  assert.equal(quoted.passages[0].text, 'The writer sums up.\n\n*All have fallen short.*\n\nThis is the verdict.');
});

test('scripture: labels right under a verse are left out; long italic lines and pause words are kept', () => {
  const ps = run('scripture-book', '# Psalms\n## Chapter 119\n*ALEPH.*\n**1** Blessed are the clean.\n**8** I will keep the rules.\n*BETH.*\n**9** How shall the young keep clean.\n**10** With my whole heart.\n\n*Selah*\n\n**11** Hidden in my heart.\n', 'b/Psalms.md');
  assert.deepEqual(pick(ps.passages, 'kind', 'verse', 'text'), [
    { kind: 'title', verse: 0, text: 'ALEPH.' },
    { kind: 'verse', verse: 1, text: 'Blessed are the clean.' },
    { kind: 'verse', verse: 8, text: 'I will keep the rules.' },
    { kind: 'verse', verse: 9, text: 'How shall the young keep clean.' },
    { kind: 'verse', verse: 10, text: 'With my whole heart. *Selah*' },
    { kind: 'verse', verse: 11, text: 'Hidden in my heart.' },
  ]);
  const supplied = run('scripture-book', '# Genesis\n## Chapter 1\n**7** And the dome was made,\n*and the waters under the dome were parted from the waters above it*\n**8** And it was named.\n', 'b/Genesis.md');
  assert.equal(supplied.passages[0].text, 'And the dome was made, *and the waters under the dome were parted from the waters above it*', 'a line past 60 characters is text');
  const runOn = run('scripture-book', '# Psalms\n## Chapter 3\n**5** I lay down.\n\n*and slept*\n\nand woke.\n', 'b/Psalms.md');
  assert.equal(runOn.passages[0].text, 'I lay down. *and slept* and woke.', 'no marker follows, so it is text');
  const absent = run('scripture-book', '# John\n## Chapter 1\n**43** a\n**44**\n*The Next Part*\n**45** b\n', 'b/John.md');
  assert.deepEqual(pick(absent.passages, 'verse', 'text'), [{ verse: 43, text: 'a' }, { verse: 45, text: 'b' }], 'a bare marker before a label stays absent');
  const division = run('scripture-book', '# Psalms\n## Chapter 41\n**13** Blessed be the name. Amen.\n\n*BOOK II*\n\n## Chapter 42\n*To the leader.*\n**1** As the deer.\n', 'b/Psalms.md');
  assert.deepEqual(pick(division.passages, 'kind', 'chapter', 'verse', 'text'), [
    { kind: 'verse', chapter: 41, verse: 13, text: 'Blessed be the name. Amen.' },
    { kind: 'title', chapter: 42, verse: 0, text: 'To the leader.' },
    { kind: 'verse', chapter: 42, verse: 1, text: 'As the deer.' },
  ], 'a label before a chapter heading is left out');
  const twoLabels = run('scripture-book', '# Nehemiah\n## Chapter 2\n**5** a\n*PART TWO*\n*The Return*\n**6** b\n', 'b/Nehemiah.md');
  assert.deepEqual(pick(twoLabels.passages, 'verse', 'text'), [{ verse: 5, text: 'a' }, { verse: 6, text: 'b' }], 'two labels in a row');
  const notes = run('verse-notes', '# Romans\n## Chapter 3\n\n**20** Note on twenty.\n\n*The Right Way*\n\n**21** Note on twenty-one.\n\n*A quotation the writer gives in italics.*\n\nThen the writer goes on.\n', 'c/Romans.md');
  assert.deepEqual(pick(notes.passages, 'verse', 'text'), [
    { verse: 20, text: 'Note on twenty.' },
    { verse: 21, text: 'Note on twenty-one.\n\n*A quotation the writer gives in italics.*\n\nThen the writer goes on.' },
  ]);
});

test('scripture: a title or intro over several lines is one passage, and a long intro is split', () => {
  const ps = run('scripture-book', '# Psalms\n## Chapter 18\n*A song for the road,\nsung at the gate.*\n**1** I will sing.\n', 'b/Psalms.md');
  assert.deepEqual(pick(ps.passages, 'kind', 'verse', 'text'), [
    { kind: 'title', verse: 0, text: 'A song for the road, sung at the gate.' },
    { kind: 'verse', verse: 1, text: 'I will sing.' },
  ]);
  const intro = run('verse-notes', '# Romans\n## Chapter 3\n\nThis chapter closes the case against\nthe whole world and opens the\nnext doctrine.\n\n**1** A note.\n', 'c/Romans.md');
  assert.deepEqual(pick(intro.passages, 'kind', 'text'), [
    { kind: 'intro', text: 'This chapter closes the case against the whole world and opens the next doctrine.' },
    { kind: 'excerpt', text: 'A note.' },
  ]);
  const long = run('verse-notes', `# Romans\n## Chapter 3\n\n${'An intro sentence here. '.repeat(40).trim()}\n\n**1** A note.\n`, 'c/Romans.md', { maxChars: 300 });
  const parts = long.passages.filter(p => p.kind === 'intro');
  assert.ok(parts.length > 1 && parts.every(p => p.text.length <= 300));
  assert.deepEqual(parts.map(p => p.part), parts.map((_, i) => i + 1));
});

test('scripture: a long unmarked chapter start is read in linear time and split at maxChars', () => {
  const text = `# John\n## Chapter 1\n*Intro starts in italics and never closes\n${'plain words of the intro.\n'.repeat(40000)}**1** a\n`;
  const started = Date.now();
  const results = [run('verse-notes', text, 'c/John.md'), run('scripture-book', text, 'b/John.md')];
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  for (const r of results) {
    const start = r.passages.filter(p => p.verse === 0);
    assert.ok(start.length > 1 && start.every(p => p.text.length <= 2400));
    assert.deepEqual(start.map(p => p.part), start.map((_, i) => i + 1));
  }
  const titled = run('scripture-book', `# John\n## Chapter 1\n${'A title line here. '.repeat(30)}\n**1** a\n`, 'b/John.md', { maxChars: 200 });
  const titles = titled.passages.filter(p => p.kind === 'title');
  assert.ok(titles.length > 1 && titles.every(p => p.text.length <= 200 && p.verse === 0));
});

test('scripture: a textual note on a range of verses is its own note', () => {
  const r = run('scripture-book', '# John\n## Chapter 3\n**1** a\n**2** b\n**3** c\n\n*Textual notes:*\n\n- 3:1 — Or "road".\n- 3:2-3 — Absent in some copies.\n', 'b/John.md');
  assert.deepEqual(pick(r.passages.filter(p => p.kind === 'note'), 'verse', 'verse_end', 'locator', 'text'), [
    { verse: 1, verse_end: 1, locator: '3:1', text: 'Or "road".' },
    { verse: 2, verse_end: 3, locator: '3:2-3', text: 'Absent in some copies.' },
  ]);
});

test('warnings cite the line of the file after lines are dropped', () => {
  const book = run('scripture-book', '# John\nJUNK\nJUNK\nJUNK\n## Chapter 1\n**1** -\nstray text\n', 'b/John.md', { dropLines: ['^JUNK$'] });
  assert.match(book.warnings[0], /^line 7: unmarked text after an absent verse/);
  const notes = run('verse-commentary', '# John\nfront\n## Chapter 1\nJUNK\n### 1:1\nloose\n', 'n/John.md', { startAt: '^## Chapter', dropLines: ['^JUNK$'] });
  assert.match(notes.warnings[0], /^line 6: text outside any excerpt/);
});

test('verse notes: one writer on one book, with intros, ranges and kept paragraphs', () => {
  const text = '# Romans\n\n*A commentary.*\n\n## Chapter 3\n\nTHEME: the argument.\n\n**21-22** A long note.\n\nIts second paragraph.\n**23** Short.\n**25** Last.\n';
  const r = run('verse-notes', text, 'c/Romans.md', { author: 'A. Writer', rangeToNext: true });
  assert.equal(r.book, 'Rom');
  assert.deepEqual(pick(r.passages, 'kind', 'verse', 'verse_end', 'heading', 'author', 'work', 'text'), [
    { kind: 'intro', verse: 0, verse_end: 0, heading: null, author: 'A. Writer', work: 'Romans', text: 'THEME: the argument.' },
    { kind: 'excerpt', verse: 21, verse_end: 22, heading: '3:21-22', author: 'A. Writer', work: 'Romans', text: 'A long note.\n\nIts second paragraph.' },
    { kind: 'excerpt', verse: 23, verse_end: 24, heading: '3:23-24', author: 'A. Writer', work: 'Romans', text: 'Short.' },
    { kind: 'excerpt', verse: 25, verse_end: 25, heading: '3:25', author: 'A. Writer', work: 'Romans', text: 'Last.' },
  ]);
  const plain = run('scripture-book', '# John\n## Chapter 1\n**1** a\n\ncontinued **2-3** b\n', 'b/John.md');
  assert.deepEqual(pick(plain.passages, 'verse', 'verse_end', 'text'), [{ verse: 1, verse_end: 1, text: 'a continued' }, { verse: 2, verse_end: 3, text: 'b' }]);
});

test('verse commentary: headers, ranges, tags, classes and long excerpts', () => {
  const long = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} ${'word '.repeat(60)}`).join('\n\n');
  const text = [
    '# John: notes by verse', '', '*Collected notes, public-domain dedication.*', '',
    '## Chapter 14', '', '### 14:27-28', '',
    '**Ann Writer** (300) · *On Peace, Book 2* · [first tag; checked: agrees · basis; quote the print]', '',
    'Para one.', '', 'Para two.', '',
    '**Bob Later** (1950) · *Letters*', '', 'Modern words.', '',
    '### 14:28', '', '**Cy Anon** · [doubtful one]', '', long, '',
    '**Dee Odd** (400) · *A Fragment I** · [x]', '', 'Stray bold close.',
  ].join('\n');
  const r = run('verse-commentary', text, 'notes/John.md', {
    tagJoin: ['quote '], tagClasses: { witness: ['doubtful'] }, studyAuthors: ['Bob Later'], maxChars: 800,
  });
  assert.equal(r.book, 'John');
  const [a, b, ...rest] = r.passages;
  assert.deepEqual(pick([a], 'author', 'year', 'work', 'chapter', 'verse', 'verse_end', 'heading', 'class', 'rights'), [
    { author: 'Ann Writer', year: 300, work: 'On Peace, Book 2', chapter: 14, verse: 27, verse_end: 28, heading: '14:27-28', class: null, rights: null },
  ]);
  assert.deepEqual(a.tags, ['first tag', 'checked: agrees · basis; quote the print']);
  assert.equal(a.text, 'Para one.\n\nPara two.');
  assert.equal(b.rights, 'study');
  const cy = rest.filter(p => p.author === 'Cy Anon');
  assert.ok(cy.length > 1, 'a long excerpt is split');
  assert.ok(cy.every(p => p.class === 'witness' && p.verse === 28 && p.year === null && p.work === null));
  assert.deepEqual(cy.map(p => p.part), cy.map((_, i) => i + 1));
  assert.ok(cy.every(p => p.text.length <= 800));
  assert.equal(rest.at(-1).work, 'A Fragment I', 'a stray closing asterisk is dropped');
  assert.deepEqual(r.warnings, []);
});

test('verse commentary reports text it cannot place', () => {
  const r = run('verse-commentary', '# John\n\n## Chapter 1\nloose text\n**A** (1) · *W*\n\n### 1:1\n**B** (2) · *W*\nok\n', 'n/John.md');
  assert.ok(r.warnings.some(w => /text outside any excerpt/.test(w)));
  assert.ok(r.warnings.some(w => /excerpt before any verse heading/.test(w)));
  assert.equal(r.passages.length, 1);
});

test('verse commentary: a verse heading it cannot read files nothing under the verse before', () => {
  const r = run('verse-commentary', '# John\n## Chapter 7\n### 7:52\n\n**Ann** (300) · *W*\n\nOn 7:52.\n\n### 7:53-8:11\n\n**Bob** (400) · *W*\n\nOn the passage.\n\n### 8:12a\n\n**Cy** (500) · *W*\n\nOn 8:12.\n', 'n/John.md');
  assert.deepEqual(pick(r.passages, 'author', 'chapter', 'verse'), [{ author: 'Ann', chapter: 7, verse: 52 }, { author: 'Cy', chapter: 8, verse: 12 }]);
  assert.match(r.warnings[0], /^line 9: verse heading not understood: ### 7:53-8:11/);
  assert.ok(r.warnings.some(w => /line 11: excerpt before any verse heading/.test(w)));
});

test('verse commentary: a header needs a year, work or tags, and takes more year forms and commas', () => {
  const text = [
    '# John', '## Chapter 1', '### 1:1', '',
    '**Ann Writer** (300) · *W*', '', 'First part.', '', '**Objection.**', '', 'Second part of Ann.', '',
    '**Old Writer** (c. 250) · *A Commentary*', '', 'Old words.', '',
    '**Ca Writer** (ca. 260), *Sermons*', '', 'Ca words.', '',
    '**Unsure Writer** (270?)', '', 'Unsure words.', '',
    '**Span Writer** (280-300) · [a tag]', '', 'Span words.', '',
    '**Odd Writer** (late) · *W*', '', 'Odd words.',
  ].join('\n');
  const r = run('verse-commentary', text, 'n/John.md', { studyAuthors: ['Ann Writer'] });
  assert.deepEqual(pick(r.passages, 'author', 'year', 'work', 'rights', 'text'), [
    { author: 'Ann Writer', year: 300, work: 'W', rights: 'study', text: 'First part.\n\n**Objection.**\n\nSecond part of Ann.' },
    { author: 'Old Writer', year: 250, work: 'A Commentary', rights: null, text: 'Old words.' },
    { author: 'Ca Writer', year: 260, work: 'Sermons', rights: null, text: 'Ca words.' },
    { author: 'Unsure Writer', year: 270, work: null, rights: null, text: 'Unsure words.' },
    { author: 'Span Writer', year: 280, work: null, rights: null, text: 'Span words.\n\n**Odd Writer** (late) · *W*\n\nOdd words.' },
  ]);
  assert.deepEqual(r.warnings, ['line 29: excerpt header not understood: **Odd Writer** (late) · *W*']);
});

test('verse commentary: a comma sets off a header part only after the year', () => {
  const r = run('verse-commentary', '# John\n## Chapter 1\n### 1:1\n\n**Ann Writer** (300) · *W*\n\nThe key word:\n\n**Grace**, *favour*\n\nmeans a gift.\n', 'n/John.md', { studyAuthors: ['Ann Writer'] });
  assert.deepEqual(pick(r.passages, 'author', 'rights', 'text'), [
    { author: 'Ann Writer', rights: 'study', text: 'The key word:\n\n**Grace**, *favour*\n\nmeans a gift.' },
  ]);
  assert.deepEqual(r.warnings, []);
});

test('verse commentary: a lone bold line that ends no sentence is reported as a possible header', () => {
  const text = '# John\nJUNK\n## Chapter 1\n### 1:1\n\n**Ann Writer** (300) · *W*\n\nAnn words.\n\n**Bob Writer**\n\nBob words.\n\n**Summary.**\n\nEnd.\n';
  const r = run('verse-commentary', text, 'n/John.md', { dropLines: ['^JUNK$'] });
  assert.equal(r.passages.length, 1);
  assert.deepEqual(r.warnings, ['line 10: bold line read as text; is it an excerpt header?']);
});

test('sectioned notes: dropped sections and lines, redaction, marked kinds and cited verses', () => {
  const text = [
    '# Topic - Sub', '', '*Built note.*', '', 'Intro text.', '',
    '## How to use it', 'skip me', '### Even this', 'and this',
    '## 1. Frame', 'Frame text [John 1:1].', '**Seen in:** a person.', 'Ask @someone_here about it.',
    '### 1.1 A claim', '- one [Rom 3:23]', '  Context: why.',
    '## Weak spots (do not use)', 'a bad argument', '### More weak', 'another',
    '## Pillar 2: Later', 'fine again',
  ].join('\n');
  const r = run('sectioned', text, 'play/t.md', {
    dropSections: ['how to use'], sectionKinds: { 'weak spots': 'guard' },
    dropLines: ['^\\*\\*Seen in:'], redact: ['@\\w+'],
  });
  assert.deepEqual(pick(r.passages, 'kind', 'heading', 'text'), [
    { kind: 'section', heading: 'Topic - Sub', text: 'Intro text.' },
    { kind: 'section', heading: '1. Frame', text: 'Frame text [John 1:1].\nAsk […] about it.' },
    { kind: 'section', heading: '1. Frame › 1.1 A claim', text: '- one [Rom 3:23]\n  Context: why.' },
    { kind: 'guard', heading: 'Weak spots (do not use)', text: 'a bad argument' },
    { kind: 'guard', heading: 'Weak spots (do not use) › More weak', text: 'another' },
    { kind: 'section', heading: 'Pillar 2: Later', text: 'fine again' },
  ]);
  assert.deepEqual(r.passages[2].refs, [{ book: 'Rom', chapter: 3, verse: 23, verseEnd: 23 }]);
});

test('a bad regex in a rule names the rule', () => {
  assert.throws(() => run('sectioned', '# x\n', 'a.md', { match: 'shelf', dropLines: ['('] }), /dropLines "\(" in the rule for "shelf"/);
});

test('prose keeps pages, headings and paragraphs; markers leave the text', () => {
  const text = [
    '# A Book', '*Some source, 1900.*', '', '## Part One', '', '[p. 1]', '',
    'First paragraph runs', 'onto a second line [p. 2] and over a page.', '',
    'Second paragraph cites John 3:16.', '[p. 3]', '', '### Notes', '', 'Third.', '',
    '## Appendix: index', 'dropped', '## Part Two', 'Last.',
  ].join('\n');
  const r = run('prose', text, 'books/a.md', { dropSections: ['appendix'], minChars: 0 });
  assert.deepEqual(pick(r.passages, 'heading', 'locator', 'text'), [
    { heading: 'Part One', locator: 'pp. 1-2', text: 'First paragraph runs onto a second line and over a page.\n\nSecond paragraph cites John 3:16.' },
    { heading: 'Part One › Notes', locator: 'p. 3', text: 'Third.' },
    { heading: 'Part Two', locator: 'p. 3', text: 'Last.' },
  ]);
  assert.deepEqual(r.passages[0].refs, [{ book: 'John', chapter: 3, verse: 16, verseEnd: 16 }]);
  assert.equal(r.header.sourceLine, 'Some source, 1900.');
});

test('a short run held for a long paragraph stays with it when the paragraph is cut', () => {
  const long = 'A sentence of the sermon that runs on. '.repeat(10).trim();
  const r = run('prose', `# S\n\nSermon 12. A Title\n\n${long}\n`, 's.md', { maxChars: 200 });
  assert.ok(r.passages.length > 1);
  assert.match(r.passages[0].text, /^Sermon 12\. A Title\n\nA sentence/);
  assert.ok(r.passages.every(p => p.text.length >= 40), 'no part is the title alone');
});

test('a run too short to stand alone goes into the next passage', () => {
  const long = 'This paragraph is long enough to stand as a passage of its own here.';
  const text = ['# Sermons', '', '## One', '', '[p. 4]', '', 'Sermon 12. A Title', '', '## Two', '', long, '', '## Three', '', 'Amen.'].join('\n');
  const r = run('prose', text, 's.md');
  assert.deepEqual(pick(r.passages, 'heading', 'locator', 'text'), [
    { heading: 'Two', locator: 'p. 4', text: `Sermon 12. A Title\n\n${long}` },
    { heading: 'Three', locator: 'p. 4', text: 'Amen.' },
  ]);
  // At 74 the two paragraphs (68 and 5 characters) are cut apart, and the
  // tail still fits when it joins at the end of the file.
  const same = run('prose', `# S\n\n[p. 4]\n\n${long}\n\n[p. 5]\n\nAmen.\n`, 's.md', { maxChars: 74 });
  assert.deepEqual(pick(same.passages, 'locator', 'text'), [{ locator: 'pp. 4-5', text: `${long}\n\nAmen.` }], 'a short tail joins the passage before it');
});

test('a passage that is mostly a list of references records none', () => {
  const index = 'Index of texts: Lev 26:1, Deut 6:4, Ps 2:7, Isa 9:6, Matt 3:17, John 1:1, John 14:28, Rom 9:5, Phil 2:6.';
  assert.deepEqual(run('prose', `# I\n\n${index}\n`, 'i.md').passages[0].refs, []);
  const essay = `${'Here the writer argues at length about the matter at hand. '.repeat(12)}See Lev 26:1, Deut 6:4, Ps 2:7, Isa 9:6, Matt 3:17, John 1:1, John 14:28, Rom 9:5, Phil 2:6.`;
  assert.equal(run('prose', `# E\n\n${essay}\n`, 'e.md').passages[0].refs.length, 9);
});

test('a reference that crosses chapters keeps the chapter it ends in', () => {
  assert.deepEqual(citedRefs('It cites Matt 26:36-27:1 here, and John 14-16, and Rom 3:23.'), [
    { book: 'Matt', chapter: 26, verse: 36, verseEnd: 1, chapterEnd: 27 },
    { book: 'John', chapter: 14, verse: null, verseEnd: null, chapterEnd: 16 },
    { book: 'Rom', chapter: 3, verse: 23, verseEnd: 23 },
  ]);
});

test('a reference broken over a hard-wrapped line is read whole, but not across a list item or a blank line', () => {
  assert.deepEqual(citedRefs('see 1\nJohn 3:16'), [{ book: '1John', chapter: 3, verse: 16, verseEnd: 16 }]);
  assert.deepEqual(citedRefs('John 3:16-\n18'), [{ book: 'John', chapter: 3, verse: 16, verseEnd: 18 }]);
  assert.deepEqual(citedRefs('Prayer list:\n1. Mark\n2. Luke'), []);
  assert.deepEqual(citedRefs('About Mark\n\n2 things to say.'), []);
  const s = run('sectioned', '# Notes\n\n## One\nThe writer cites 1\nJohn 3:16 here.\n', 's.md');
  assert.deepEqual(s.passages[0].refs, [{ book: '1John', chapter: 3, verse: 16, verseEnd: 16 }]);
});

test('chunk cuts at paragraphs, then sentences, then spaces', () => {
  assert.deepEqual(chunk('a b\n\nc d', 100), ['a b\n\nc d']);
  assert.deepEqual(chunk('aaaa\n\nbbbb', 6), ['aaaa', 'bbbb']);
  assert.deepEqual(chunk('One two. Three four. Five six.', 12), ['One two.', 'Three four.', 'Five six.']);
  const hard = chunk('x'.repeat(25), 10);
  assert.ok(hard.every(p => p.length <= 10));
  assert.equal(hard.join(''), 'x'.repeat(25));
});

test('chunk refuses a size below 1 rather than looping forever', () => {
  for (const bad of [-100, 0.5, NaN]) assert.throws(() => chunk('x'.repeat(250), bad), /maxChars must be at least 1/);
  assert.throws(() => run('prose', `# P\n\n${'word '.repeat(50)}\n`, 'p.md', { maxChars: -100 }), /maxChars must be at least 1/);
});

test('tags split at semicolons, joining the fragments a rule names', () => {
  assert.deepEqual(splitTags('a; b; quote c; d', ['quote ']), ['a', 'b; quote c', 'd']);
  assert.deepEqual(splitTags('a; quote c', []), ['a', 'quote c']);
});
