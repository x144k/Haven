'use strict';

// Scripture references for the resident bot's corpus
// (src/residentBot/corpus/refs.js): the forms people type, lists and spans,
// books of one chapter, and the English words that must not read as books.
//
//   node --test test/residentBotRefs.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { bookId, parseReferences, formatReference, BOOKS } = require('../src/residentBot/corpus/refs');

const refs = (text) => parseReferences(text).map(formatReference);

test('book names, abbreviations and ordinals resolve to one id each', () => {
  assert.equal(bookId('Jn'), 'John');
  assert.equal(bookId('1 Cor'), '1Cor');
  assert.equal(bookId('I Corinthians'), '1Cor');
  assert.equal(bookId('First Thessalonians'), '1Thess');
  assert.equal(bookId('3 Kingdoms'), '1Kgs');
  assert.equal(bookId('Song of Songs'), 'Song');
  assert.equal(bookId('Ecclesiasticus'), 'Sir');
  assert.equal(bookId('Apocalypse'), 'Rev');
  assert.equal(bookId('1_Samuel'), '1Sam', 'file names use underscores');
  assert.equal(bookId('Hezekiah'), null);
  // Every alias belongs to exactly one book.
  const seen = new Map();
  for (const b of BOOKS) {
    for (const a of b.aliases) {
      assert.ok(!seen.has(a) || seen.get(a) === b.id, `${a} is claimed by ${seen.get(a)} and ${b.id}`);
      seen.set(a, b.id);
    }
  }
});

test('verses, spans and the dot separator', () => {
  assert.deepEqual(refs('Jn 14:28'), ['John 14:28']);
  assert.deepEqual(refs('see 1 Cor 15:3-4.'), ['1 Corinthians 15:3-4']);
  assert.deepEqual(refs('Matt 26:36-27:1'), ['Matthew 26:36-27:1']);
  assert.deepEqual(refs('John 14.28'), ['John 14:28']);
  assert.deepEqual(refs('Rev. 19:16'), ['Revelation 19:16']);
  assert.deepEqual(refs('John 10:29–30'), ['John 10:29-30'], 'an en dash');
  const [r] = parseReferences('Jn 14:28');
  assert.deepEqual({ book: r.book, chapter: r.chapter, verse: r.verse, verseEnd: r.verseEnd, chapterEnd: r.chapterEnd },
    { book: 'John', chapter: 14, verse: 28, verseEnd: 28, chapterEnd: null });
});

test('lists keep the book; a new reference ends the list', () => {
  assert.deepEqual(refs('John 11:11, 14'), ['John 11:11', 'John 11:14']);
  assert.deepEqual(refs('Rom 3:23; 6:23'), ['Romans 3:23', 'Romans 6:23']);
  assert.deepEqual(refs('Matt 4:6; Ps 91:11-13'), ['Matthew 4:6', 'Psalms 91:11-13']);
  assert.deepEqual(refs('Phlm 1:6, 2 Jn 1'), ['Philemon 1:6', '2 John 1:1']);
  assert.deepEqual(refs('Rom 3:23, 2 Cor 5:8'), ['Romans 3:23', '2 Corinthians 5:8']);
  assert.deepEqual(refs('John 3:16, 17th century'), ['John 3:16'], 'an ordinal is not a verse');
});

test('chapters and the other numbering of the Psalms', () => {
  assert.deepEqual(refs('John 14-16'), ['John 14-16']);
  assert.deepEqual(refs('Psalm 91'), ['Psalms 91']);
  const [ps] = parseReferences('Ps 90(91)');
  assert.equal(ps.chapter, 90);
  assert.equal(ps.alt, 91);
});

test('a lone number in a book of one chapter is a verse', () => {
  assert.deepEqual(refs('Jude 3'), ['Jude 1:3']);
  assert.deepEqual(refs('Obad 1-4'), ['Obadiah 1:1-4']);
  assert.deepEqual(refs('Jude 1:3'), ['Jude 1:3']);
});

test('English words are not books', () => {
  assert.deepEqual(refs('the ratio is 5:3, not 4:3'), []);
  assert.deepEqual(refs('I am 5 minutes away'), []);
  assert.deepEqual(refs('my job 3 times'), []);
  assert.deepEqual(refs('re 2:1 see above'), []);
  // Capitalised, or with a verse for longer names, they are.
  assert.deepEqual(refs('Is 53:5'), ['Isaiah 53:5']);
  assert.deepEqual(refs('Job 3'), ['Job 3']);
  assert.deepEqual(refs('acts 2:38'), ['Acts 2:38']);
  assert.deepEqual(refs('mark 4'), [], 'a bare chapter needs a capital');
  assert.deepEqual(refs('call his name John. 14 And he'), [], 'a full name and a full stop end a sentence');
  assert.deepEqual(refs('see Jn. 14 and John. 14:28'), ['John 14', 'John 14:28'], 'an abbreviation\'s dot, or a verse, keeps it');
});

test('a word that only ends in a book name is not one', () => {
  assert.deepEqual(refs('Bejohn 3:16'), []);
  assert.deepEqual(refs('x2 John 1'), ['John 1'], 'the 2 belongs to x2, so this is John, not 2 John');
});

test('a range ends where the next reference starts, and never runs backwards', () => {
  assert.deepEqual(refs('- John 3:16\n- 1 Cor 13:4'), ['John 3:16', '1 Corinthians 13:4']);
  assert.deepEqual(refs('- Psalm 23\n- 1 Cor 13'), ['Psalms 23', '1 Corinthians 13']);
  assert.deepEqual(refs('Compare John 3:16 — 1 John 4:9'), ['John 3:16', '1 John 4:9']);
  assert.deepEqual(refs('Rom 3:23, 18-1 Cor 13:4'), ['Romans 3:23', 'Romans 3:18', '1 Corinthians 13:4'], 'in a list too');
  assert.deepEqual(refs('John 3:16 - 14 people came'), ['John 3:16']);
  assert.deepEqual(refs('Psalm 23 - 1 more thing'), ['Psalms 23']);
  assert.deepEqual(refs('Jude 3-1'), ['Jude 1:3']);
  assert.equal(parseReferences('John 3:16 - 14 people')[0].text, 'John 3:16');
});

test('a number too long to be a chapter or verse is not cut down', () => {
  assert.deepEqual(refs('Is 2024 over yet?'), []);
  assert.deepEqual(refs('Est. 1990'), []);
  assert.deepEqual(refs('Jude 1000'), []);
  assert.deepEqual(refs('John 1:1234'), []);
  assert.deepEqual(refs('Psalm 119:1176'), []);
  assert.deepEqual(refs('Psalm 119:176'), ['Psalms 119:176']);
});

test('a name glued to its number needs a colon and a verse', () => {
  assert.deepEqual(refs('a PS5, an MI6 file and ES6 modules'), []);
  assert.deepEqual(refs('written in ES5.1 syntax'), []);
  assert.deepEqual(refs('Jn3:16'), ['John 3:16']);
});

test('a reference does not run across a line break', () => {
  assert.deepEqual(refs('Prayer list:\n1. Mark\n2. Luke\n3. John'), []);
  assert.deepEqual(refs('Thanks Mark\n3 of us are coming'), []);
  assert.deepEqual(refs('verse 1\nJohn 3:16'), ['John 3:16'], 'the 1 on the line above is no ordinal');
  assert.deepEqual(refs('John 3:16\n- 17 people'), ['John 3:16']);
  assert.deepEqual(refs('John 3:16,\n2. Pray daily'), ['John 3:16']);
  assert.deepEqual(refs('1 Cor 13:4'), ['1 Corinthians 13:4'], 'a no-break space is a space');
});

test('spans and list items can cross chapters', () => {
  assert.deepEqual(refs('Rom 3:23; 6:23-7:2'), ['Romans 3:23', 'Romans 6:23-7:2']);
  assert.deepEqual(refs('Rom 3:23, 6:23-7:2, 5'), ['Romans 3:23', 'Romans 6:23-7:2', 'Romans 7:5']);
  const [, item] = parseReferences('Rom 3:23; 6:23-7:2');
  assert.deepEqual({ chapter: item.chapter, verse: item.verse, verseEnd: item.verseEnd, chapterEnd: item.chapterEnd },
    { chapter: 6, verse: 23, verseEnd: 2, chapterEnd: 7 });
  assert.deepEqual(refs('Gen 1-2:3'), ['Genesis 1:1-2:3'], 'a whole chapter to a verse of the next');
  const [g] = parseReferences('Gen 1-2:3');
  assert.deepEqual({ chapter: g.chapter, verse: g.verse, verseEnd: g.verseEnd, chapterEnd: g.chapterEnd },
    { chapter: 1, verse: 1, verseEnd: 3, chapterEnd: 2 });
  assert.deepEqual(refs('Matt 26:36-27:1, 5'), ['Matthew 26:36-27:1', 'Matthew 27:5'], 'the list goes on in the end chapter');
});

test('a bare number after a comma is a verse only where a citation could end', () => {
  assert.deepEqual(refs('Read John 3:16, 5 times a day'), ['John 3:16']);
  assert.deepEqual(refs('Compare John 3:16, 1 John, and 2 Peter'), ['John 3:16']);
  assert.deepEqual(refs('John 3:16, 10:30am'), ['John 3:16']);
  assert.deepEqual(refs('(John 3:16, 18)'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18 and 20'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18f'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('Rom 3:23, 6:23ff.'), ['Romans 3:23', 'Romans 6:23']);
});

test('ordinals typed as "1st" or glued to the name, and numbered names', () => {
  assert.deepEqual(refs('1st Samuel 3'), ['1 Samuel 3']);
  assert.deepEqual(refs('2nd Chronicles 7'), ['2 Chronicles 7']);
  assert.deepEqual(refs('2 Esdras 3'), ['Ezra 3']);
  assert.deepEqual(refs('1st john 3'), [], 'still needs a capital');
  assert.deepEqual(refs('1stJohn 3:16'), ['1 John 3:16']);
  assert.deepEqual(refs('IICor 5:17'), ['2 Corinthians 5:17']);
  assert.deepEqual(refs('IJn 3:16'), ['1 John 3:16']);
  assert.deepEqual(refs('the IP 10.0.0.1 and an iMac 27.5'), []);
});

test('a bare verse after a comma may end at a bracket, a slash, "or" or a translation tag', () => {
  assert.deepEqual(refs('John 3:16, 17 (NASB)'), ['John 3:16', 'John 3:17']);
  assert.deepEqual(refs('Ps 51:10, 12 (ESV)'), ['Psalms 51:10', 'Psalms 51:12']);
  assert.deepEqual(refs('John 3:16, 17 [LXX]'), ['John 3:16', 'John 3:17']);
  assert.deepEqual(refs('John 3:16, 18 or 20'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18/20'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18 KJV'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 12 NA28'), ['John 3:16', 'John 3:12']);
  assert.deepEqual(refs('John 3:16, 18 And 20'), ['John 3:16', 'John 3:18']);
  // Markdown, HTML and footnote marks around a citation.
  assert.deepEqual(refs('*Ps 51:10, 12*'), ['Psalms 51:10', 'Psalms 51:12']);
  assert.deepEqual(refs('**Ps 51:10, 12**'), ['Psalms 51:10', 'Psalms 51:12']);
  assert.deepEqual(refs('_John 3:16, 18_'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('| John 3:16, 18 | love |'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18<sup>1</sup>'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18¹'), ['John 3:16', 'John 3:18']);
  assert.deepEqual(refs('John 3:16, 18 “quote”'), ['John 3:16', 'John 3:18']);
  // Other words still end the list.
  assert.deepEqual(refs('John 3:16, 5 times'), ['John 3:16']);
  assert.deepEqual(refs('John 3:16, 5 Times'), ['John 3:16'], 'a tag is all capitals');
  assert.deepEqual(refs('John 3:16, 5 ordinary days'), ['John 3:16'], '"or" is a whole word');
  assert.deepEqual(refs('John 3:16, 5 ABCDEFG'), ['John 3:16'], 'a tag has at most six characters');
});

test('only a spaced dash keeps a range end from being the next reference\'s ordinal', () => {
  assert.deepEqual(refs('Ps 23:1-3 John 10:11'), ['Psalms 23:1-3', 'John 10:11']);
  assert.deepEqual(refs('Isa 53:1-3 John 1:29'), ['Isaiah 53:1-3', 'John 1:29']);
  assert.deepEqual(refs('Matt 5:1-2 Peter 1:3'), ['Matthew 5:1-2']);
  assert.deepEqual(refs('Rom 8:28 - 2 Cor 4:17'), ['Romans 8:28', '2 Corinthians 4:17']);
  assert.deepEqual(refs('John 3:16 — 1 John 4:9'), ['John 3:16', '1 John 4:9']);
  // A range forwards would fit as well, so the spacing alone decides.
  assert.deepEqual(refs('Rom 8:1 – 2 Cor 4:17'), ['Romans 8:1', '2 Corinthians 4:17']);
  assert.deepEqual(refs('Rom 8:1 -2 Cor 4:17'), ['Romans 8:1', '2 Corinthians 4:17'], 'a space on one side is enough');
  assert.deepEqual(refs('Rom 8:1- 2 Cor 4:17'), ['Romans 8:1', '2 Corinthians 4:17']);
  // A list item that runs backwards keeps its start, as the first reference does.
  assert.deepEqual(refs('Rom 3:23; 6:23-5:2'), ['Romans 3:23', 'Romans 6:23']);
});

test('any whitespace but a line break is a space', () => {
  assert.deepEqual(refs('1 John 3:16'), ['1 John 3:16'], 'a thin space');
  assert.deepEqual(refs('John 3: 16'), ['John 3:16'], 'a narrow no-break space');
  assert.deepEqual(refs('John 3:16 – 18'), ['John 3:16-18'], 'en spaces');
  assert.deepEqual(refs('John　3:16'), ['John 3:16'], 'an ideographic space');
  assert.deepEqual(refs('John 3:16'), [], 'a line separator is a line break');
  assert.deepEqual(refs('John 3:16, 18 Next'), ['John 3:16', 'John 3:18'], 'and ends a list as a newline does');
});

test('a glued name in small letters may take a dot before the verse', () => {
  assert.deepEqual(refs('Jn3.16'), ['John 3:16']);
  assert.deepEqual(refs('Gen1.1 and Mt5.3'), ['Genesis 1:1', 'Matthew 5:3']);
  assert.deepEqual(refs('1Cor13.4'), ['1 Corinthians 13:4']);
  assert.deepEqual(refs('Rom8.28'), ['Romans 8:28']);
  assert.deepEqual(refs('ES5.1 and PS4.5'), [], 'in capitals it is a version number');
  assert.deepEqual(refs('Ps23'), [], 'without a verse it is a token');
});

test('a Roman numeral glued to the name needs a colon before the verse', () => {
  assert.deepEqual(refs('IJn 3:16'), ['1 John 3:16']);
  assert.deepEqual(refs('IMac 27.5'), []);
  assert.deepEqual(refs('IICor 5.17'), []);
  assert.deepEqual(refs('IIIJn 4'), []);
  assert.deepEqual(refs('1stJohn 3.16'), ['1 John 3:16'], 'an ordinal in figures and letters still counts');
});

test('0, or a number with a leading zero, is no chapter or verse', () => {
  assert.deepEqual(refs('my job 9:00-5:00'), []);
  assert.deepEqual(refs('Job 0:1'), []);
  assert.deepEqual(refs('Job 9:05'), []);
  assert.deepEqual(refs('gen 2.0 hardware'), []);
  assert.deepEqual(refs('John 3:16, 05'), ['John 3:16']);
});
