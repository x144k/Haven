'use strict';

// The resident bot's quote check (src/residentBot/quoteCheck.js): the text
// form that decides an exact match, the word comparison ported from Python's
// difflib, and the verdicts. The expected ratios, opcodes and windows were
// taken from Python's difflib.SequenceMatcher(autojunk=False) and the search
// tool's own functions on the same text.
//
//   node --test test/residentBotQuoteCheck.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { canon, wordDiff, bestWindow, checkQuote, compareWords } = require('../src/residentBot/quoteCheck');

// "light-" ends the first passage and "house" starts the second.
const KEEPER = {
  id: 'p1', sourceId: 'a', ord: 1,
  text: 'The old keeper climbed the *narrow* stair each evening, and he said, “The lamp must never go out while ships are on the water.” When the wind rose he stayed by the light-',
};
const WINDOW = { id: 'p2', sourceId: 'a', ord: 2, text: 'house window until the morning came [p. 14] and the boats were home.' };
const MARKET = { id: 'p3', sourceId: 'b', ord: 3, text: 'A different book about bread, salt and the long road to the market town.' };
const PASSAGES = [KEEPER, WINDOW, MARKET];

test('case, accents and the kind of quote mark do not count', () => {
  assert.equal(canon('The CAFÉ'), canon('the cafe'));
  assert.equal(canon('cafe\u{301}'), 'cafe', 'a combining accent');
  assert.equal(canon('\u{5e9}\u{5c1}\u{5b8}\u{5dc}\u{5d5}\u{5b9}\u{5dd}'), '\u{5e9}\u{5dc}\u{5d5}\u{5dd}', 'Hebrew points');
  assert.equal(canon('“Hello,” she said, ‘it’s late’'), canon('"hello," she said, \'it\'s late\''));
  assert.equal(canon('don\u{2bc}t'), "don't", 'a modifier letter apostrophe');
  assert.equal(canon('«word» „word‟'), '"word" "word"');
  assert.equal(canon('καλός'), canon('καλοσ'), 'a final sigma is a sigma');
});

test('dashes, Markdown emphasis and page markers do not count', () => {
  assert.equal(canon('well\u{2014}known'), 'well-known');
  assert.equal(canon('well\u{2013}known'), canon('well-known'));
  assert.equal(canon('a **bold** and _plain_ word'), 'a bold and plain word');
  assert.equal(canon('the end of one page [p. 12] and the next [page xiv] here'), 'the end of one page and the next here');
  assert.equal(canon('a page [P.12] marker'), 'a page marker');
});

test('a word broken at a line end is joined, other hyphens stay', () => {
  assert.equal(canon('the lan-\ntern'), 'the lantern');
  assert.equal(canon('the lan -  \n  tern'), 'the lantern');
  assert.equal(canon('the lan\u{2010}\ntern'), 'the lantern', 'any dash');
  assert.equal(canon('a well-lit room'), 'a well-lit room');
  assert.equal(canon('a well- lit room'), 'a well- lit room', 'only a line end joins');
});

test('spacing does not count, with Python\'s idea of a space', () => {
  assert.equal(canon('  one\t two\n\nthree\u{a0}four\u{3000}five  '), 'one two three four five');
  assert.equal(canon('one\u{85}two'), 'one two', 'next line is a space to Python');
  assert.equal(canon('one\u{feff}two'), 'one\u{feff}two', 'a byte order mark is not');
});

test('wordDiff names the changed, added and dropped words', () => {
  const { ratio, differences } = wordDiff(
    canon('the keeper lit the old lamp before the storm reached the harbour'),
    canon('the keeper lit the lamp before the great storm reached the harbour wall'),
  );
  assert.equal(ratio, 0.88);
  assert.deepEqual(differences, [
    { op: 'added', quote: 'old', source: '' },
    { op: 'dropped', quote: '', source: 'great' },
    { op: 'dropped', quote: '', source: 'wall' },
  ]);
  assert.deepEqual(wordDiff('the keeper lit the brass lamp at dusk', 'the keeper lit the iron lamp at dusk'),
    { ratio: 0.875, differences: [{ op: 'changed', quote: 'brass', source: 'iron' }] });
  assert.deepEqual(wordDiff('the same words', 'the same words'), { ratio: 1, differences: [] });
});

test('a quote found as written is exact', () => {
  assert.deepEqual(checkQuote('The lamp must never go out while ships are on the water', PASSAGES),
    { verdict: 'exact', match: 1, passageIds: ['p1'], sourceWording: null, differences: [] });
  assert.equal(checkQuote('he said, "the lamp must never go out', PASSAGES).verdict, 'exact', 'straight quotes and capitals');
  assert.deepEqual(checkQuote('until the morning came and the boats were home', PASSAGES).passageIds, ['p2'], 'across a page marker');
});

test('the same words with other punctuation are exact_words', () => {
  assert.deepEqual(checkQuote('the lamp must never go out, while ships are on the water!', PASSAGES), {
    verdict: 'exact_words',
    match: 1,
    passageIds: ['p1'],
    sourceWording: 'the lamp must never go out while ships are on the water',
    differences: [],
  });
});

test('a quote with a few words wrong is close, and says which', () => {
  // A window one word short of "water" scores higher than one with a second
  // changed word, so "sea" comes back as added rather than changed.
  assert.deepEqual(checkQuote('the lamp must never go dark while ships are on the sea', PASSAGES), {
    verdict: 'close',
    match: 0.87,
    passageIds: ['p1'],
    sourceWording: 'the lamp must never go out while ships are on the',
    differences: [{ op: 'changed', quote: 'dark', source: 'out' }, { op: 'added', quote: 'sea', source: '' }],
  });
});

test('a quote the passages do not hold is weak', () => {
  const r = checkQuote('nobody remembers the colour of the first door', PASSAGES);
  assert.equal(r.verdict, 'weak');
  assert.equal(r.match, 0.308);
  assert.deepEqual(r.passageIds, ['p1']);
  assert.equal(r.sourceWording, 'the old keeper climbed the');
  assert.deepEqual(r.differences, [
    { op: 'added', quote: 'nobody remembers', source: '' },
    { op: 'changed', quote: 'colour of', source: 'old keeper climbed' },
    { op: 'added', quote: 'first door', source: '' },
  ]);
});

test('too few words, or nothing to check against', () => {
  assert.equal(checkQuote('the lamp', PASSAGES).verdict, 'too_short');
  assert.equal(checkQuote('chapter 12 verse 3', PASSAGES).verdict, 'too_short', 'digits are not counted as words');
  assert.deepEqual(checkQuote('the lamp must never go out', []),
    { verdict: 'not_found', match: 0, passageIds: [], sourceWording: null, differences: [] });
});

test('a quote can run across two passages that follow one another', () => {
  const quote = 'he stayed by the lighthouse window until the morning came';
  assert.deepEqual(checkQuote(quote, PASSAGES),
    { verdict: 'exact', match: 1, passageIds: ['p1', 'p2'], sourceWording: null, differences: [] });
  assert.deepEqual(checkQuote(quote, [WINDOW, KEEPER]).passageIds, ['p1', 'p2'], 'in any order given');
  assert.notEqual(checkQuote(quote, [KEEPER, { ...WINDOW, ord: 3 }]).verdict, 'exact', 'not with a passage between them');
  assert.notEqual(checkQuote(quote, [KEEPER, { ...WINDOW, sourceId: 'b' }]).verdict, 'exact', 'not from another source');
});

// Five short verses in a row, and one further on.
const VERSES = ['In the first light the hills were still.', 'Then a voice said: rise and walk.',
  'And the man rose up at once.', 'He took his mat and went home.', 'The crowd saw it and wondered.']
  .map((text, i) => ({ id: `v${i + 1}`, sourceId: 'gospel', ord: 10 + i, text }))
  .concat({ id: 'v9', sourceId: 'gospel', ord: 20, text: 'Later they spoke of it often.' });

test('a quote can run across several short passages, and the tightest run is named', () => {
  const r = checkQuote('rise and walk. And the man rose up at once. He took his mat', VERSES);
  assert.equal(r.verdict, 'exact');
  assert.deepEqual(r.passageIds, ['v2', 'v3', 'v4']);
  // v2 to v4 holds this too, and is tried from an earlier start.
  assert.deepEqual(checkQuote('And the man rose up at once. He took his mat', VERSES).passageIds, ['v3', 'v4']);
  assert.deepEqual(checkQuote('the hills were still. Then a voice said: rise and walk. And the man rose up at once. He took his mat and went home. The crowd saw', VERSES).passageIds,
    ['v1', 'v2', 'v3', 'v4', 'v5']);
  assert.notEqual(checkQuote('the crowd saw it and wondered. Later they spoke', VERSES).verdict, 'exact', 'not across a gap');
  // A run is not tried once the passages inside it hold as many words as the
  // quote: with "at once" in the middle verse, this quote could not span it.
  assert.deepEqual(checkQuote('the man rose up', VERSES).passageIds, ['v3']);
});

test('an exact quote starts and ends on whole words', () => {
  const p = [{ id: 'x', sourceId: 's', ord: 1, text: 'And she said it plainly, then walked on.' }];
  assert.equal(checkQuote('she said it plainly', p).verdict, 'exact');
  assert.notEqual(checkQuote('he said it plainly', p).verdict, 'exact', 'inside "she"');
  assert.notEqual(checkQuote('she said it plain', p).verdict, 'exact', 'inside "plainly"');
  assert.equal(checkQuote('said it plainly, then', p).verdict, 'exact', 'punctuation inside is fine');
});

test('a capital sigma at a word\'s end matches a final sigma', () => {
  const p = [{ id: 'g', sourceId: 's', ord: 1, text: 'ἐν ἀρχῇ ἦν ὁ λόγος, καὶ ὁ λόγος ἦν πρὸς τὸν θεόν' }];
  assert.equal(checkQuote('ΚΑΙ Ο ΛΟΓΟΣ ΗΝ ΠΡΟΣ ΤΟΝ ΘΕΟΝ', p).verdict, 'exact');
});

test('one passage is preferred to a pair, and a closer match to a weaker one', () => {
  assert.deepEqual(checkQuote('until the morning came', PASSAGES).passageIds, ['p2']);
  const r = checkQuote('the long road to the market city', PASSAGES);
  assert.equal(r.verdict, 'close');
  assert.deepEqual(r.passageIds, ['p3']);
});

test('compareWords gives difflib\'s opcodes and ratio', () => {
  // difflib takes the longest block first and matches only around it, so it
  // misses the longer common sequence "one two three four".
  assert.deepEqual(compareWords('red green blue one two three four'.split(' '), 'one x two x three x four x red green blue'.split(' ')), {
    ratio: 0.3333333333333333,
    opcodes: [['insert', 0, 0, 0, 8], ['equal', 0, 3, 8, 11], ['delete', 3, 7, 11, 11]],
  });
  // Of two equal blocks, the first in a wins.
  assert.deepEqual(compareWords('a b x a b'.split(' '), ['a', 'b']),
    { ratio: 0.5714285714285714, opcodes: [['equal', 0, 2, 0, 2], ['delete', 2, 5, 2, 2]] });
  // With the junk heuristic on (Python's default), words that make up more
  // than 1% of a long text are mostly ignored, and the ratio here is 0.
  const long = ['night'];
  for (let i = 0; i < 125; i++) long.push('the', 'lamp');
  assert.deepEqual(compareWords(['the', 'lamp', 'burned'], long), {
    ratio: 0.015748031496062992,
    opcodes: [['insert', 0, 0, 0, 1], ['equal', 0, 2, 1, 3], ['replace', 2, 3, 3, 251]],
  });
  assert.deepEqual(compareWords([], []), { ratio: 1, opcodes: [] });
  assert.deepEqual(compareWords(['a'], []), { ratio: 0, opcodes: [['delete', 0, 1, 0, 0]] });
});

test('bestWindow finds the stretch of the source nearest the quote', () => {
  const text = canon('Rain fell on the harbour all night. The keeper lit the lamp, trimmed the wick and watched the dark water until the bell rang twice for the boats.');
  assert.deepEqual(bestWindow('the keeper lit a lamp and trimmed the wick', text),
    { ratio: 0.8235294117647058, wording: 'the keeper lit the lamp trimmed the wick' });
  assert.deepEqual(bestWindow('watched the water until the bell rang', text),
    { ratio: 0.9333333333333333, wording: 'watched the dark water until the bell rang' });
  assert.deepEqual(bestWindow('the boats came home before the rain', text),
    { ratio: 0.3333333333333333, wording: 'the harbour all night the' });
  assert.deepEqual(bestWindow('one two three', ''), { ratio: 0, wording: '' });
});
