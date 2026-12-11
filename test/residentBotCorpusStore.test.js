'use strict';

// The resident bot's corpus index (src/residentBot/corpus/store.js): a file
// and its passages are replaced as one, the full-text index follows every
// change, and an index from another schema version, or a file that holds
// other data, is refused rather than misread.
//
//   node --test test/residentBotCorpusStore.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openCorpus, indexedFiles, replaceSource, touchSource, removeSource, stats } = require('../src/residentBot/corpus/store');

const source = (rel, extra = {}) => ({
  path: rel, shelf: rel.split('/')[0], title: 'A Title', class: 'ours', adapter: 'prose',
  bytes: 10, mtime_ms: 1000, sha256: 'h-' + rel, ...extra,
});

const fts = (db, q) => db.prepare('SELECT rowid FROM passages_fts WHERE passages_fts MATCH ? ORDER BY rowid').all(q).map(r => r.rowid);

test('replacing a source swaps all its passages and keeps the full-text index in step', () => {
  const db = openCorpus(':memory:');
  replaceSource(db, source('shelf/a.md'), [
    { kind: 'prose', text: 'The lantern was lit at dusk.' },
    { kind: 'prose', text: 'Quiet harbours wait.', heading: 'Harbours', locator: 'p. 4' },
  ]);
  assert.equal(fts(db, 'lantern').length, 1);
  assert.equal(fts(db, 'harbour').length, 1, 'porter stemming matches the plural');
  assert.equal(fts(db, 'harbours').length, 1, 'headings are indexed too');

  replaceSource(db, source('shelf/a.md', { sha256: 'h2' }), [{ kind: 'prose', text: 'Only a meadow now.' }]);
  assert.deepEqual(fts(db, 'lantern'), [], 'old passages leave the index');
  assert.equal(fts(db, 'meadow').length, 1);
  const row = db.prepare('SELECT passage_count, sha256 FROM sources WHERE path = ?').get('shelf/a.md');
  assert.deepEqual({ ...row }, { passage_count: 1, sha256: 'h2' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM passages').get().n, 1);
  db.close();
});

test('verse passages, tags and warnings round-trip', () => {
  const db = openCorpus(':memory:');
  replaceSource(db, source('bible/X/John.md', { adapter: 'scripture-book', translation: 'X', book: 'John', warnings: ['line 9: stray text'] }), [
    { kind: 'verse', book: 'John', chapter: 1, verse: 1, verse_end: 1, text: 'First words.' },
    { kind: 'excerpt', book: 'John', chapter: 1, verse: 1, verse_end: 3, author: 'A Writer', work: 'On John', tags: ['tag one'], text: 'Comment.' },
  ]);
  const p = db.prepare('SELECT * FROM passages WHERE kind = ?').get('excerpt');
  assert.equal(p.verse_end, 3);
  assert.deepEqual(JSON.parse(p.tags), ['tag one']);
  const s = db.prepare('SELECT warnings FROM sources').get();
  assert.deepEqual(JSON.parse(s.warnings), ['line 9: stray text']);
  const st = stats(db);
  assert.equal(st.sources, 1);
  assert.equal(st.passages, 2);
  assert.equal(st.withWarnings, 1);
  db.close();
});

test('copies share a hash, and cited references are kept per passage', () => {
  const db = openCorpus(':memory:');
  replaceSource(db, source('s/c.md'), [
    { kind: 'section', text: 'Same  words\nhere.', refs: [{ book: 'John', chapter: 14, verse: 28 }, { book: 'Ps', chapter: 91 }] },
    { kind: 'section', text: 'Same words here.', class: 'witness', rights: 'study' },
  ]);
  const ps = db.prepare('SELECT id, hash, class, rights FROM passages ORDER BY ord').all();
  assert.equal(ps[0].hash, ps[1].hash, 'spacing does not change the hash');
  assert.equal(ps[0].class, null, 'no class of its own: the source decides');
  assert.equal(ps[1].class, 'witness');
  assert.equal(ps[1].rights, 'study');
  const refs = db.prepare('SELECT book, chapter, verse, verse_end FROM passage_refs WHERE passage_id = ? ORDER BY book').all(ps[0].id).map(r => ({ ...r }));
  assert.deepEqual(refs, [
    { book: 'John', chapter: 14, verse: 28, verse_end: 28 },
    { book: 'Ps', chapter: 91, verse: null, verse_end: null },
  ]);
  removeSource(db, 's/c.md');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM passage_refs').get().n, 0, 'refs go with their passage');
  db.close();
});

test('a reference that crosses chapters keeps its end chapter', () => {
  const db = openCorpus(':memory:');
  replaceSource(db, source('s/span.md'), [
    { kind: 'section', text: 'Cites a span.', refs: [
      { book: 'John', chapter: 14, verse: 28, verseEnd: 3, chapterEnd: 15 },
      { book: 'Ps', chapter: 91, verse: null, verseEnd: null, chapterEnd: 92 },
      { book: 'Matt', chapter: 26, verse: 36, verseEnd: null, chapterEnd: 27 },
    ] },
  ]);
  const refs = db.prepare('SELECT book, chapter, verse, chapter_end, verse_end FROM passage_refs ORDER BY book').all().map(r => ({ ...r }));
  assert.deepEqual(refs, [
    { book: 'John', chapter: 14, verse: 28, chapter_end: 15, verse_end: 3 },
    { book: 'Matt', chapter: 26, verse: 36, chapter_end: 27, verse_end: null },
    { book: 'Ps', chapter: 91, verse: null, chapter_end: 92, verse_end: null },
  ]);
  // A lookup by a verse inside each span finds it.
  const covers = db.prepare(`SELECT COUNT(*) AS n FROM passage_refs WHERE book = ?
    AND (chapter < ? OR (chapter = ? AND (verse IS NULL OR verse <= ?)))
    AND (COALESCE(chapter_end, chapter) > ? OR (COALESCE(chapter_end, chapter) = ? AND (verse_end IS NULL OR verse_end >= ?)))`);
  const finds = (b, c, v) => covers.get(b, c, c, v, c, c, v).n;
  assert.equal(finds('John', 14, 30), 1);
  assert.equal(finds('John', 15, 1), 1);
  assert.equal(finds('John', 15, 4), 0);
  assert.equal(finds('Ps', 92, 5), 1);
  assert.equal(finds('Matt', 27, 50), 1, 'no end verse: the whole end chapter');
  db.close();
});

test('touch updates size and time only; remove drops passages and index rows', () => {
  const db = openCorpus(':memory:');
  replaceSource(db, source('s/b.md'), [{ kind: 'prose', text: 'A willow by the river.' }]);
  touchSource(db, 's/b.md', { bytes: 11, mtime_ms: 2000 });
  const r = indexedFiles(db).get('s/b.md');
  assert.equal(r.bytes, 11);
  assert.equal(r.mtime_ms, 2000);
  assert.equal(r.sha256, 'h-s/b.md');
  removeSource(db, 's/b.md');
  assert.equal(indexedFiles(db).size, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM passages').get().n, 0);
  assert.deepEqual(fts(db, 'willow'), []);
  db.close();
});

test('an index from another schema version is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-corpus-'));
  const file = path.join(dir, 'corpus.db');
  try {
    openCorpus(file).close();
    const ro = openCorpus(file, { readonly: true });
    ro.close();
    const Database = require('better-sqlite3');
    const raw = new Database(file);
    raw.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
    raw.close();
    assert.throws(() => openCorpus(file), /different version of the corpus index \(99, expected 2\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an index built before chapter_end is refused before anything is created in it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-corpus-'));
  const file = path.join(dir, 'corpus.db');
  const Database = require('better-sqlite3');
  const schema = () => { const d = new Database(file, { readonly: true }); try { return d.prepare('SELECT type, name FROM sqlite_master ORDER BY name').all().map(r => `${r.type} ${r.name}`); } finally { d.close(); } };
  try {
    // Version 1's layout: the same, less the end chapter of a reference.
    openCorpus(file).close();
    const raw = new Database(file);
    raw.exec("DROP INDEX passage_refs_span; ALTER TABLE passage_refs DROP COLUMN chapter_end; UPDATE meta SET value = '1' WHERE key = 'schema_version'");
    raw.close();
    const before = schema();
    for (const readonly of [false, true]) {
      assert.throws(() => openCorpus(file, { readonly }), /different version of the corpus index \(1, expected 2\); delete it and ingest again/);
    }
    assert.deepEqual(schema(), before, 'nothing was created');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a first build that fails partway leaves an empty file, which the next open builds', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-corpus-'));
  const file = path.join(dir, 'corpus.db');
  const Database = require('better-sqlite3');
  try {
    // The run dies after the tables, before the version is written.
    const prepare = Database.prototype.prepare;
    const cut = t.mock.method(Database.prototype, 'prepare', function (sql, ...rest) {
      if (/^INSERT OR IGNORE INTO meta/.test(sql)) throw new Error('power cut');
      return prepare.call(this, sql, ...rest);
    });
    assert.throws(() => openCorpus(file), /power cut/);
    cut.mock.restore();
    assert.equal(fs.statSync(file).size, 0, 'no half-built tables');
    assert.throws(() => openCorpus(file, { readonly: true }), /holds no corpus index yet/);
    openCorpus(file).close();
    openCorpus(file, { readonly: true }).close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file that holds other data is refused before anything is written to it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-corpus-'));
  const Database = require('better-sqlite3');
  const tables = f => { const d = new Database(f, { readonly: true }); try { return d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name); } finally { d.close(); } };
  try {
    const other = path.join(dir, 'other.db');
    const raw = new Database(other);
    raw.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
    raw.close();
    assert.throws(() => openCorpus(other), /holds other data, not a corpus index/);
    assert.throws(() => openCorpus(other, { readonly: true }), /holds other data/);
    assert.deepEqual(tables(other), ['notes'], 'no corpus tables were added');

    // Another store with a meta table and a schema_version of its own.
    const lookalike = path.join(dir, 'lookalike.db');
    const look = new Database(lookalike);
    look.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES ('schema_version', '1'); CREATE TABLE documents (id INTEGER PRIMARY KEY)");
    look.close();
    assert.throws(() => openCorpus(lookalike), /holds other data/);
    assert.deepEqual(tables(lookalike), ['documents', 'meta']);

    // An empty file is a new index.
    const empty = path.join(dir, 'empty.db');
    fs.writeFileSync(empty, '');
    openCorpus(empty).close();
    assert.ok(tables(empty).includes('sources'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
