'use strict';

// The resident bot's quote check: before the bot puts words in quotation
// marks, they must be found in a passage of the library. The verdict says how
// close the source comes:
//
// exact        the quote is in the passage as written, once case, accents,
//              the kind of quote marks and dashes, Markdown emphasis, page
//              markers and spacing are set aside (see canon)
// exact_words  the same words in the same order; only punctuation or
//              hyphenation differs
// close        most of the words match (a ratio of 0.7 or more); the words
//              that differ are listed
// weak         the nearest stretch of the source shares few of the words
//
// canon, bestWindow and wordDiff are ports of the quote check in the
// library's search tool: the same normal form, and Python's
// difflib.SequenceMatcher (junk heuristic off) run over lists of words, so the
// ratios agree to the last bit. Where a Python character class means
// something else in JavaScript, it is spelt out. checkQuote goes further than
// the search tool in three places: an exact quote must start and end on word
// boundaries, a quote may run across any number of passages that follow one
// another, and a capital sigma at a word's end matches a final sigma.

// Combining marks dropped once the text is decomposed (NFD): the accents and
// breathings of Latin, Greek and Cyrillic, the Hebrew points and cantillation
// marks, and the Arabic vowel signs.
const MARKS = /[\u{300}-\u{36f}\u{483}-\u{489}\u{591}-\u{5c7}\u{610}-\u{61a}\u{64b}-\u{65f}]/gu;

// Python's \s, which is not JavaScript's: it also takes U+001C to U+001F and
// U+0085 (next line), and leaves out U+FEFF (the byte order mark).
const WS = '[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u{1680}\\u{2000}-\\u{200a}\\u{2028}\\u{2029}\\u{202f}\\u{205f}\\u{3000}]';
// A page marker a scan left in the text: "[p. 12]", "[page xiv]".
const PAGE_MARK = new RegExp(`\\[(?:p\\.|page)${WS}?[0-9ivxlcdm]+\\]`, 'gu');
// A word broken by a hyphen at a line end ("lan-" then "tern"), as OCR leaves it.
const LINE_END_HYPHEN = new RegExp(`${WS}*-${WS}*\\n${WS}*`, 'gu');
const WS_RUN = new RegExp(`${WS}+`, 'gu');

// A word for the comparison: letters and digits, with apostrophes inside
// ("don't"). The same characters as Python's [^\W_].
const WORD = /[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu;
// A word for the length check, as Python's [^\W\d_]: letters and the numbers
// that are not digits (Roman numerals, fractions), but no digits.
const COUNTED_WORD = /[\p{L}\p{Nl}\p{No}]+(?:'[\p{L}\p{Nl}\p{No}]+)*/gu;

const MIN_WORDS = 3;
const EXACT_WORDS = 0.999;
const CLOSE = 0.7;

// Lowercased and decomposed, without the marks above, with the curly and the
// modifier-letter apostrophe as a plain one and the Greek final sigma as the
// medial one. The sigma is folded before lowercasing, as the search tool
// does, so a capital sigma at a word's end still lowercases to the final
// form; it is kept that way so both checks agree.
function norm(s) {
  return String(s ?? '').normalize('NFD').replace(MARKS, '')
    .replace(/[\u{2019}\u{2bc}]/gu, "'").replace(/\u{3c2}/gu, '\u{3c3}')
    .toLowerCase();
}

// The text form compared for an exact quote. Case, accents, the kind of quote
// marks and dashes, Markdown emphasis, page markers, words broken at a line
// end and spacing do not count.
function canon(s) {
  return norm(s)
    .replace(PAGE_MARK, ' ')
    .replace(/\*/g, '')
    .replace(/_/g, ' ')
    .replace(/[\u{2018}\u{2019}\u{201a}\u{201b}\u{2032}`\u{b4}]/gu, "'")
    .replace(/[\u{201c}-\u{201f}\u{2033}\u{ab}\u{bb}]/gu, '"')
    .replace(/[\u{2010}-\u{2015}]/gu, '-')
    .replace(LINE_END_HYPHEN, '')
    .replace(WS_RUN, ' ')
    .replace(/^ | $/g, '');
}

const words = (s) => s.match(WORD) || [];

// ---------------------------------------------------------------------------
// Python's difflib.SequenceMatcher(None, a, b, autojunk=False), as far as
// get_matching_blocks, get_opcodes and ratio go. With the junk heuristic on,
// difflib mostly ignores any word that makes up more than 1% of a text of 200
// words or more, and in a long passage that is "the" and "of".

// Each distinct word becomes a small integer, so the matcher compares numbers.
function encode(list, ids) {
  const out = new Int32Array(list.length);
  for (let i = 0; i < list.length; i++) {
    let id = ids.get(list[i]);
    if (id === undefined) {
      id = ids.size;
      ids.set(list[i], id);
    }
    out[i] = id;
  }
  return out;
}

// Where each word occurs in b, in order: difflib's b2j. Built once for a
// whole text, it serves every window of it, since a window's own b2j is the
// same positions cut to the window and shifted.
function positionsOf(b, size) {
  const pos = Array.from({ length: size }, () => []);
  for (let p = 0; p < b.length; p++) pos[b[p]].push(p);
  return pos;
}

// The first index in the sorted list xs whose value is at least v.
function lowerBound(xs, v) {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// find_longest_match builds, for each word of a, a dictionary from positions
// in b to the length of the match ending there, and reads the one built for
// the word before. Two typed arrays stand in for those dictionaries, so none
// is allocated or cleared: an entry counts only if it carries the number of
// the row before.
function rowTables(size) {
  return {
    len: [new Int32Array(size + 1), new Int32Array(size + 1)],
    stamp: [new Int32Array(size + 1), new Int32Array(size + 1)],
    row: 0,
  };
}

// find_longest_match over a[alo:ahi] and w[blo:bhi], where w is the window of
// b that starts at s. Of the longest blocks, the one that starts first in a,
// then first in w, wins. Without junk or popular words, the steps difflib
// takes afterwards to widen the block never change it, so they are left out.
function longestMatch(a, alo, ahi, pos, s, blo, bhi, t) {
  let besti = alo;
  let bestj = blo;
  let bestsize = 0;
  const lo = s + blo;
  const hi = s + bhi;
  // A row number no entry carries, so nothing from an earlier call counts.
  t.row += 1;
  for (let i = alo; i < ahi; i++) {
    const row = ++t.row;
    const cur = row & 1;
    const len = t.len[cur];
    const stamp = t.stamp[cur];
    const prevLen = t.len[cur ^ 1];
    const prevStamp = t.stamp[cur ^ 1];
    const ps = pos[a[i]];
    for (let x = lowerBound(ps, lo); x < ps.length && ps[x] < hi; x++) {
      const p = ps[x];
      // Slot p + 1 holds the match ending at p, so slot p holds the one
      // ending just before it.
      const k = (prevStamp[p] === row - 1 ? prevLen[p] : 0) + 1;
      len[p + 1] = k;
      stamp[p + 1] = row;
      if (k > bestsize) {
        besti = i - k + 1;
        bestj = p - s - k + 1;
        bestsize = k;
      }
    }
  }
  return [besti, bestj, bestsize];
}

// The blocks get_matching_blocks finds before it sorts them: the longest
// block, then the longest on either side of it, and so on.
function findBlocks(a, pos, s, lb, t) {
  const found = [];
  const queue = [[0, a.length, 0, lb]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const m = longestMatch(a, alo, ahi, pos, s, blo, bhi, t);
    const [i, j, k] = m;
    if (k) {
      found.push(m);
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return found;
}

// get_matching_blocks: [i, j, size] in order, adjacent blocks joined, ending
// with [len(a), len(b), 0].
function matchingBlocks(a, pos, s, lb, t) {
  const found = findBlocks(a, pos, s, lb, t);
  found.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  const blocks = [];
  let [i1, j1, k1] = [0, 0, 0];
  for (const [i2, j2, k2] of found) {
    if (i1 + k1 === i2 && j1 + k1 === j2) {
      k1 += k2;
    } else {
      if (k1) blocks.push([i1, j1, k1]);
      [i1, j1, k1] = [i2, j2, k2];
    }
  }
  if (k1) blocks.push([i1, j1, k1]);
  blocks.push([a.length, lb, 0]);
  return blocks;
}

function opcodesOf(blocks) {
  const out = [];
  let i = 0;
  let j = 0;
  for (const [ai, bj, size] of blocks) {
    const tag = i < ai && j < bj ? 'replace' : i < ai ? 'delete' : j < bj ? 'insert' : '';
    if (tag) out.push([tag, i, ai, j, bj]);
    i = ai + size;
    j = bj + size;
    if (size) out.push(['equal', ai, i, bj, j]);
  }
  return out;
}

// difflib's ratio: twice the matched words over the words in both lists, or 1
// when both are empty. Written in Python's order of operations, so the
// floating-point result is the same.
const ratioOf = (matches, length) => (length ? 2 * matches / length : 1);

// SequenceMatcher(None, a, b, autojunk=False) for two lists of words: its
// get_opcodes, with Python's tuples as arrays, and its ratio.
function compareWords(a, b) {
  const ids = new Map();
  const ea = encode(a, ids);
  const eb = encode(b, ids);
  const blocks = matchingBlocks(ea, positionsOf(eb, ids.size), 0, eb.length, rowTables(eb.length));
  const matches = blocks.reduce((sum, block) => sum + block[2], 0);
  return { ratio: ratioOf(matches, a.length + b.length), opcodes: opcodesOf(blocks) };
}

const DIFF_OPS = { replace: 'changed', delete: 'added', insert: 'dropped' };

// How the quote's words differ from the source's (both already in canon
// form). "added" words are in the quote but not the source; "dropped" ones
// are in the source but left out of the quote.
function wordDiff(quoteC, foundC) {
  const a = words(quoteC);
  const b = words(foundC);
  const { ratio, opcodes } = compareWords(a, b);
  const differences = [];
  for (const [op, i1, i2, j1, j2] of opcodes) {
    if (op === 'equal') continue;
    differences.push({ op: DIFF_OPS[op], quote: a.slice(i1, i2).join(' '), source: b.slice(j1, j2).join(' ') });
  }
  return { ratio, differences };
}

// The stretch of the text that best matches the quote, word by word (both in
// canon form). As in the search tool, windows as long as the quote are tried
// every quarter of its length, then every start within half a quote of the
// best one, with lengths from three words shorter to half again as long.
//
// That is a few thousand comparisons for a long quote, so a window is
// compared only if it could beat the best so far: difflib's matched words
// never outnumber the words the window has in common with the quote, so
// twice those over both lengths is a ceiling on its ratio. Skipping a window
// whose ceiling is no better leaves the result as the full search gives it.
function bestWindow(quoteC, textC) {
  const qa = words(quoteC);
  const ta = words(textC);
  const n = qa.length;
  if (!ta.length) return { ratio: 0, wording: '' };
  const ids = new Map();
  const a = encode(qa, ids);
  const t = encode(ta, ids);
  const pos = positionsOf(t, ids.size);
  const rows = rowTables(t.length);
  // How often each word is in the quote, and in the window being counted.
  const want = new Int32Array(ids.size);
  for (const x of a) want[x] += 1;
  const have = new Int32Array(ids.size);

  let best = -1;
  let bi = 0;
  let bl = n;
  // The window t[i:end] with `common` words in common with the quote: its
  // ratio, or -1 when it cannot beat the best so far.
  const tryWindow = (i, end, common) => {
    const length = n + end - i;
    if (ratioOf(common, length) <= best) return -1;
    let matches = 0;
    for (const [, , k] of findBlocks(a, pos, i, end - i, rows)) matches += k;
    return ratioOf(matches, length);
  };

  const step = Math.max(1, Math.floor(n / 4));
  for (let i = 0; i < Math.max(1, t.length - n + 1); i += step) {
    const end = Math.min(t.length, i + n);
    let common = 0;
    for (let p = i; p < end; p++) if (have[t[p]]++ < want[t[p]]) common++;
    for (let p = i; p < end; p++) have[t[p]]--;
    const r = tryWindow(i, end, common);
    if (r > best) {
      best = r;
      bi = i;
      bl = n;
    }
  }

  // The starts are fixed around the best window of the first pass; a better
  // one found on the way does not move them.
  const half = Math.floor(n / 2);
  const minL = Math.max(1, n - 3);
  const maxL = n + half + 4;
  const lo = Math.max(0, bi - half);
  const hi = Math.min(t.length, bi + half + 1);
  for (let i = lo; i < hi; i++) {
    let end = i;
    let common = 0;
    for (let L = minL; L < maxL; L++) {
      const stop = Math.min(t.length, i + L);
      // Past the end of the text a longer window is the same window, and
      // cannot beat the best a second time.
      if (stop === end) continue;
      for (; end < stop; end++) if (have[t[end]]++ < want[t[end]]) common++;
      const r = tryWindow(i, end, common);
      if (r > best) {
        best = r;
        bi = i;
        bl = L;
      }
    }
    for (let p = i; p < end; p++) have[t[p]]--;
  }
  return { ratio: best, wording: ta.slice(bi, bi + bl).join(' ') };
}

// Python's round(x, 3). toFixed rounds the exact value of x, as Python does,
// but takes a value exactly halfway up where Python takes the even neighbour.
// The only numbers exactly halfway at three decimals are odd multiples of
// 1/16 (0.0625, 0.3125 ...).
function round3(x) {
  const sixteenths = x * 16;
  if (Number.isInteger(sixteenths) && sixteenths % 2 !== 0) {
    const f = Math.floor(x * 1000);
    return (f % 2 === 0 ? f : f + 1) / 1000;
  }
  return Number(x.toFixed(3));
}

// What to check a quote of n words against: each passage alone, then each
// run of passages that follow one another in the same source, joined with a
// line break as the search tool joins neighbours (so a word hyphenated across
// them is whole again). A quote that runs from one passage into another
// covers every passage between them, so a run is tried only while the
// passages between its first and last hold fewer words than the quote: two
// passages always, a run of short verses as far as the quote could reach.
// Shorter runs come first, single passages before them all, so of equal
// results the tightest wins.
function candidates(passages, n) {
  const out = passages.map(p => ({ passageIds: [p.id], text: String(p.text ?? '') }));
  const bySource = new Map();
  for (const p of passages) {
    if (!bySource.has(p.sourceId)) bySource.set(p.sourceId, []);
    bySource.get(p.sourceId).push(p);
  }
  for (const list of bySource.values()) {
    list.sort((x, y) => x.ord - y.ord);
    const sizes = list.map(p => words(canon(p.text)).length);
    for (let i = 0; i < list.length; i++) {
      let between = 0;
      for (let j = i + 1; j < list.length && list[j].ord === list[j - 1].ord + 1; j++) {
        if (j > i + 1) between += sizes[j - 1];
        if (between >= n) break;
        const run = list.slice(i, j + 1);
        out.push({ passageIds: run.map(p => p.id), text: run.map(p => p.text ?? '').join('\n') });
      }
    }
  }
  // A stable sort keeps the order of the source and start within a length.
  return out.sort((x, y) => x.passageIds.length - y.passageIds.length);
}

// The most any stretch of text can score against the quote's words qa: a
// stretch of L words shares at most c = min(L, common) words with the quote,
// where common is what the whole text shares with it, so its ratio is at
// most 2c / (n + c) for a quote of n words.
function ceiling(qa, text) {
  const want = new Map();
  for (const w of qa) want.set(w, (want.get(w) || 0) + 1);
  let common = 0;
  for (const w of words(text)) {
    const left = want.get(w);
    if (left) { want.set(w, left - 1); common++; }
  }
  return ratioOf(common, qa.length + common);
}

// Final sigma as medial sigma once more, after canon: canon folds it before
// lowercasing, so a capital sigma at a word's end comes out final.
const sigma = (s) => s.replace(/\u{3c2}/gu, '\u{3c3}');

// Whether text holds quote with no letter or digit right before or after it
// that would make it part of a longer word, so "he said it" is not found
// inside "she said it".
const WORD_CHAR = /^[\p{L}\p{N}]$/u;
function holds(text, quote) {
  const startsWord = WORD_CHAR.test([...quote][0] ?? '');
  const endsWord = WORD_CHAR.test([...quote].at(-1) ?? '');
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
    const before = [...text.slice(Math.max(0, i - 2), i)].at(-1) ?? '';
    const after = [...text.slice(i + quote.length, i + quote.length + 2)][0] ?? '';
    if (!(startsWord && WORD_CHAR.test(before)) && !(endsWord && WORD_CHAR.test(after))) return true;
  }
  return false;
}

// Check a quote against passages ({ id, sourceId, ord, text }). Returns the
// best result:
//   { verdict, match, passageIds, sourceWording, differences }
// verdict is exact, exact_words, close or weak as above; too_short for fewer
// than three words (digits do not count), which could be found almost
// anywhere; not_found when there was no passage to check. match is the word
// ratio to three places. sourceWording and differences (see wordDiff) are
// those of the best stretch of the source; an exact match has no differences
// and its wording is null, as the quote itself is the wording.
function checkQuote(quote, passages) {
  const none = (verdict) => ({ verdict, match: 0, passageIds: [], sourceWording: null, differences: [] });
  if ((norm(quote).match(COUNTED_WORD) || []).length < MIN_WORDS) return none('too_short');
  const qc = sigma(canon(quote));
  const cands = candidates(passages || [], words(qc).length).map(c => ({ ...c, text: sigma(canon(c.text)) }));
  if (!cands.length) return none('not_found');

  const exact = cands.find(c => holds(c.text, qc));
  if (exact) return { verdict: 'exact', match: 1, passageIds: exact.passageIds, sourceWording: null, differences: [] };

  // The candidate that could score highest is scored first; any that cannot
  // reach its ratio cannot win, so it is passed over. The rest are scored in
  // order, so the tightest of equal results still wins.
  const qa = words(qc);
  const top = cands.map(c => ceiling(qa, c.text));
  const first = top.indexOf(Math.max(...top));
  const floor = bestWindow(qc, cands[first].text).ratio;
  let best = null;
  cands.forEach((c, i) => {
    if (top[i] < floor) return;
    const found = bestWindow(qc, c.text);
    if (!best || found.ratio > best.ratio) best = { ...found, passageIds: c.passageIds };
  });
  return {
    verdict: best.ratio >= EXACT_WORDS ? 'exact_words' : best.ratio >= CLOSE ? 'close' : 'weak',
    match: round3(best.ratio),
    passageIds: best.passageIds,
    sourceWording: best.wording,
    differences: wordDiff(qc, best.wording).differences,
  };
}

module.exports = { canon, wordDiff, bestWindow, checkQuote, compareWords };
