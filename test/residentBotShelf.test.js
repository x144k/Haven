'use strict';

// The resident bot's shelf (src/residentBot/shelf.js): documents kept as
// numbered versions that are never overwritten, and the gap log of what the
// library could not answer.
//
//   node --test test/residentBotShelf.test.js

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const S = require('../src/residentBot/shelf');

test('saving adds versions; the newest is in use; old ones stay readable', () => {
  const db = S.openShelf(':memory:');
  assert.equal(S.getDocument(db, 'instructions'), null);
  assert.equal(S.putDocument(db, 'instructions', 'First text.', { by: 'admin-1', note: 'start' }), 1);
  assert.equal(S.putDocument(db, 'instructions', 'Second text.'), 2);
  assert.equal(S.putDocument(db, 'instructions', 'Second text.'), 2, 'the same text adds nothing');
  assert.equal(S.getDocument(db, 'instructions').body, 'Second text.');
  const v1 = S.getDocument(db, 'instructions', { version: 1 });
  assert.equal(v1.body, 'First text.');
  assert.equal(v1.created_by, 'admin-1');
  assert.equal(v1.note, 'start');
  // Going back is saving the old text again.
  assert.equal(S.putDocument(db, 'instructions', v1.body, { note: 'back to 1' }), 3);
  S.putDocument(db, 'examples', 'An example.');
  assert.deepEqual(S.listDocuments(db).map(d => [d.name, d.version, d.versions]), [['examples', 1, 1], ['instructions', 3, 3]]);
  db.close();
});

test('document names and sizes are checked', () => {
  const db = S.openShelf(':memory:');
  assert.throws(() => S.putDocument(db, 'Bad Name', 'x'), /document name/);
  assert.throws(() => S.putDocument(db, '../escape', 'x'), /document name/);
  assert.throws(() => S.putDocument(db, 'ok', '   '), /needs text/);
  assert.throws(() => S.putDocument(db, 'ok', 'x'.repeat(200_001)), /at most/);
  db.close();
});

test('gaps are logged, listed and resolved', () => {
  const db = S.openShelf(':memory:');
  const a = S.logGap(db, { kind: 'thin', query: 'rare council canon', detail: { hits: 0 } });
  S.logGap(db, { kind: 'rejected_quote', query: 'a misquote', detail: { source: 's/x.md' } });
  assert.throws(() => S.logGap(db, { kind: 'whatever' }), /unknown gap kind/);
  assert.deepEqual(S.listGaps(db).map(g => g.kind), ['thin', 'rejected_quote']);
  assert.deepEqual(S.listGaps(db, { kind: 'thin' })[0].detail, { hits: 0 });
  assert.equal(S.resolveGap(db, a, 'filed a new source'), true);
  assert.equal(S.resolveGap(db, a, 'again'), false, 'resolving twice changes nothing');
  assert.deepEqual(S.listGaps(db).map(g => g.kind), ['rejected_quote']);
  assert.equal(S.listGaps(db, { all: true }).find(g => g.id === a).resolution, 'filed a new source');
  const big = S.logGap(db, { kind: 'correction', detail: { text: 'y'.repeat(20_000) } });
  const stored = S.listGaps(db, { all: true }).find(g => g.id === big).detail;
  assert.ok(typeof stored.truncated === 'string' && stored.truncated.length <= 7900, 'a long detail is cut and still parses');
  db.close();
});

test('a long detail full of characters JSON escapes still fits the cap', () => {
  const db = S.openShelf(':memory:');
  for (const ch of ['"', '\\', '\u0001']) {
    const id = S.logGap(db, { kind: 'correction', detail: { text: ch.repeat(20_000) } });
    const raw = db.prepare('SELECT detail FROM gaps WHERE id = ?').get(id).detail;
    assert.ok(raw.length <= 8000, `${JSON.stringify(ch)}: ${raw.length} characters stored`);
    assert.ok(raw.length > 7000, 'the cut keeps most of what fits');
    assert.equal(typeof JSON.parse(raw).truncated, 'string');
  }
  db.close();
});

test('gaps since a time, given as ISO or as SQLite writes it', () => {
  const db = S.openShelf(':memory:');
  const id = S.logGap(db, { kind: 'thin', query: 'q' });
  db.prepare('UPDATE gaps SET at = ? WHERE id = ?').run('2026-12-11 10:38:31', id);
  const since = s => S.listGaps(db, { since: s }).length;
  assert.equal(since('2026-12-11T09:38:31.404Z'), 1, 'an hour before, same day');
  assert.equal(since('2026-12-11T00:00:00.000Z'), 1, 'the start of that day');
  assert.equal(since('2026-12-11T10:38:31Z'), 1, 'the very second');
  assert.equal(since('2026-12-11T10:38:32Z'), 0, 'a second after');
  assert.equal(since('2026-12-11T12:00:00+02:00'), 1, 'an offset is turned into UTC');
  assert.equal(since('2026-12-11 10:00:00'), 1, 'SQLite form');
  assert.equal(since(new Date('2026-12-11T10:00:00Z')), 1, 'a Date');
  assert.throws(() => since('yesterday'), /since/);
  db.close();
});

test('a save is not lost when another connection writes during it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-shelf-'));
  const file = path.join(dir, 'shelf.sqlite');
  const a = S.openShelf(file);
  const b = S.openShelf(file);
  b.pragma('busy_timeout = 0');
  try {
    assert.equal(S.putDocument(a, 'notes', 'First.'), 1);
    // Between putDocument's read of the newest version and its insert, the
    // other connection tries to save too.
    let other = null;
    const watched = {
      transaction: fn => a.transaction(fn),
      prepare: (sql) => {
        if (/^INSERT/.test(sql) && other === null) {
          try { other = S.putDocument(b, 'notes', 'From the other connection.'); } catch (e) { other = e.code; }
        }
        return a.prepare(sql);
      },
    };
    assert.equal(S.putDocument(watched, 'notes', 'Second.'), 2, 'the save in progress goes through');
    assert.equal(other, 'SQLITE_BUSY', 'the other connection waits its turn instead');
    assert.equal(S.putDocument(b, 'notes', 'From the other connection.'), 3);
  } finally {
    a.close();
    b.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the corpus index will not open a shelf file in its place', () => {
  const { openCorpus } = require('../src/residentBot/corpus/store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-shelf-'));
  try {
    const file = path.join(dir, 'shelf.db');
    S.openShelf(file).close();
    assert.throws(() => openCorpus(file), /holds other data/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
