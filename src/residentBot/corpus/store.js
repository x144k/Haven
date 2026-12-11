'use strict';

// The resident bot's corpus index: one SQLite file built from a folder of
// Markdown sources (see ingest.js). It is derived data. The sources stay
// where they are, read only, and the index can be deleted and rebuilt at any
// time without touching anything else, which is also why it lives in its own
// file rather than in Haven's database (and why it works the same when Haven
// itself runs on Postgres).
//
// sources   one row per indexed file: where it is, how it was parsed, and how
//           the bot may use it (class: ours, witness or playbook; rights:
//           open or study, the latter quoted only briefly)
// passages  the pieces a source was cut into, in order: a verse, a verse-keyed
//           excerpt, an entry or a chunk of prose, with the reference, heading
//           and locator (page, volume, timestamp) a citation needs
//           A passage may carry its own class and rights when they differ
//           from its source's (one writer in a collection of many), and a
//           hash of its text so copies filed in several places can be shown
//           once
// passage_refs  the Scripture references a passage mentions, so a lookup by
//           verse also finds the essays and notes that cite it. A row
//           covers chapter:verse (the whole chapter when verse is null)
//           through chapter_end:verse_end, where chapter_end is set only
//           when the reference crosses chapters and a null verse_end means
//           the whole end chapter
// passages_fts  full-text index over passages, kept in step by triggers

const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 2 added passage_refs.chapter_end.
const SCHEMA_VERSION = 2;

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS sources (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      shelf TEXT NOT NULL,
      title TEXT,
      source_line TEXT,
      class TEXT NOT NULL,
      rights TEXT NOT NULL DEFAULT 'open',
      ocr INTEGER NOT NULL DEFAULT 0,
      adapter TEXT NOT NULL,
      translation TEXT,
      versification TEXT,
      book TEXT,
      bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      parser_key TEXT,
      passage_count INTEGER NOT NULL DEFAULT 0,
      warnings TEXT,
      indexed_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS sources_shelf ON sources(shelf);
    CREATE TABLE IF NOT EXISTS passages (
      id INTEGER PRIMARY KEY,
      source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      ord INTEGER NOT NULL,
      kind TEXT NOT NULL,
      book TEXT,
      chapter INTEGER,
      verse INTEGER,
      verse_end INTEGER,
      heading TEXT,
      locator TEXT,
      author TEXT,
      year INTEGER,
      work TEXT,
      tags TEXT,
      class TEXT,
      rights TEXT,
      part INTEGER,
      hash TEXT NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS passages_source ON passages(source_id, ord);
    CREATE INDEX IF NOT EXISTS passages_ref ON passages(book, chapter, verse) WHERE book IS NOT NULL;
    CREATE INDEX IF NOT EXISTS passages_hash ON passages(hash);
    CREATE TABLE IF NOT EXISTS passage_refs (
      passage_id INTEGER NOT NULL REFERENCES passages(id) ON DELETE CASCADE,
      book TEXT NOT NULL,
      chapter INTEGER NOT NULL,
      verse INTEGER,
      verse_end INTEGER,
      chapter_end INTEGER
    );
    CREATE INDEX IF NOT EXISTS passage_refs_ref ON passage_refs(book, chapter, verse);
    -- The few references that cross chapters, by the chapter they end in,
    -- so a lookup by chapter finds those that began in an earlier one.
    CREATE INDEX IF NOT EXISTS passage_refs_span ON passage_refs(book, chapter_end, chapter) WHERE chapter_end IS NOT NULL;
    CREATE INDEX IF NOT EXISTS passage_refs_passage ON passage_refs(passage_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
      text, heading,
      content='passages', content_rowid='id',
      tokenize='porter unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS passages_ai AFTER INSERT ON passages BEGIN
      INSERT INTO passages_fts(rowid, text, heading) VALUES (new.id, new.text, new.heading);
    END;
    CREATE TRIGGER IF NOT EXISTS passages_ad AFTER DELETE ON passages BEGIN
      INSERT INTO passages_fts(passages_fts, rowid, text, heading) VALUES ('delete', old.id, old.text, old.heading);
    END;
    CREATE TRIGGER IF NOT EXISTS passages_au AFTER UPDATE ON passages BEGIN
      INSERT INTO passages_fts(passages_fts, rowid, text, heading) VALUES ('delete', old.id, old.text, old.heading);
      INSERT INTO passages_fts(rowid, text, heading) VALUES (new.id, new.text, new.heading);
    END;
  `);
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
}

// Whether an existing file holds something other than a corpus index:
// another app's database, or the bot's shelf, which has a schema_version
// too but none of these tables.
function holdsOtherData(db) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
  if (!tables.size) return false;
  if (!tables.has('meta') || !tables.has('sources')) return true;
  return !db.prepare("SELECT 1 FROM meta WHERE key = 'schema_version'").get();
}

// Open (and create if needed) the index at file. readonly opens an existing
// one for lookups only. A file that holds other data, or an index built by
// another version, is refused before anything is written to it.
function openCorpus(file, { readonly = false } = {}) {
  if (!readonly && file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file, readonly ? { readonly: true, fileMustExist: true } : {});
  try {
    if (holdsOtherData(db)) throw new Error(`${file} holds other data, not a corpus index; point corpusPath at a file of its own`);
    // A file with no tables yet (a new or 0-byte one) is a new index.
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()) {
      const version = parseInt(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, 10);
      if (version !== SCHEMA_VERSION) {
        throw new Error(`${file} was built by a different version of the corpus index (${version || 'unknown'}, expected ${SCHEMA_VERSION}); delete it and ingest again`);
      }
    } else if (readonly) {
      throw new Error(`${file} holds no corpus index yet; ingest first`);
    }
    db.pragma('foreign_keys = ON');
    if (!readonly) {
      // The index can always be rebuilt, so a lost last write is cheap.
      db.pragma('synchronous = NORMAL');
      // In one transaction, so a run that dies partway leaves no half-built
      // index for the next open to refuse. WAL is switched on after it,
      // since that writes a header, and a failed first build should leave
      // the file empty.
      db.transaction(() => createSchema(db))();
      db.pragma('journal_mode = WAL');
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

// Path, size, time, hash and parser key of every indexed file, for deciding
// what changed.
function indexedFiles(db) {
  const map = new Map();
  for (const r of db.prepare('SELECT id, path, bytes, mtime_ms, sha256, parser_key FROM sources').all()) map.set(r.path, r);
  return map;
}

const SOURCE_COLS = ['path', 'shelf', 'title', 'source_line', 'class', 'rights', 'ocr', 'adapter', 'translation', 'versification', 'book', 'bytes', 'mtime_ms', 'sha256', 'parser_key', 'passage_count', 'warnings'];
const PASSAGE_COLS = ['source_id', 'ord', 'kind', 'book', 'chapter', 'verse', 'verse_end', 'heading', 'locator', 'author', 'year', 'work', 'tags', 'class', 'rights', 'part', 'hash', 'text'];

// Copies of one text get one hash however they are spaced.
function textHash(text) {
  return crypto.createHash('sha1').update(String(text).replace(/\s+/g, ' ').trim()).digest('hex');
}

// Replace one file's source row and all its passages in a single
// transaction, so a lookup never sees half a file.
function replaceSource(db, source, passages) {
  const del = db.prepare('DELETE FROM sources WHERE path = ?');
  const insSource = db.prepare(`INSERT INTO sources (${SOURCE_COLS.join(', ')}) VALUES (${SOURCE_COLS.map(() => '?').join(', ')})`);
  const insPassage = db.prepare(`INSERT INTO passages (${PASSAGE_COLS.join(', ')}) VALUES (${PASSAGE_COLS.map(() => '?').join(', ')})`);
  const insRef = db.prepare('INSERT INTO passage_refs (passage_id, book, chapter, verse, verse_end, chapter_end) VALUES (?, ?, ?, ?, ?, ?)');
  return db.transaction(() => {
    del.run(source.path);
    const row = { ...source, rights: source.rights || 'open', passage_count: passages.length, ocr: source.ocr ? 1 : 0, warnings: source.warnings && source.warnings.length ? JSON.stringify(source.warnings) : null };
    const id = Number(insSource.run(...SOURCE_COLS.map(c => row[c] ?? null)).lastInsertRowid);
    passages.forEach((p, ord) => {
      const r = { ...p, source_id: id, ord, hash: textHash(p.text), tags: p.tags && p.tags.length ? JSON.stringify(p.tags) : null };
      const pid = insPassage.run(...PASSAGE_COLS.map(c => r[c] ?? null)).lastInsertRowid;
      for (const ref of p.refs || []) {
        // A verse with no end is that one verse, but a span into a later
        // chapter with no end verse runs to the end of that chapter.
        const chapterEnd = ref.chapterEnd ?? null;
        const verseEnd = ref.verseEnd ?? (chapterEnd === null ? ref.verse : null) ?? null;
        insRef.run(pid, ref.book, ref.chapter, ref.verse ?? null, verseEnd, chapterEnd);
      }
    });
    return id;
  })();
}

// Update only the size and time of a file whose bytes did not change (a
// touch, a copy), so the next run need not hash it again.
function touchSource(db, rel, { bytes, mtime_ms }) {
  db.prepare('UPDATE sources SET bytes = ?, mtime_ms = ? WHERE path = ?').run(bytes, mtime_ms, rel);
}

function removeSource(db, rel) {
  db.prepare('DELETE FROM sources WHERE path = ?').run(rel);
}

function stats(db) {
  const totals = db.prepare('SELECT COUNT(*) AS sources, COALESCE(SUM(passage_count), 0) AS passages FROM sources').get();
  const byClass = db.prepare('SELECT class, COUNT(*) AS sources, SUM(passage_count) AS passages FROM sources GROUP BY class ORDER BY class').all();
  const byAdapter = db.prepare('SELECT adapter, COUNT(*) AS sources, SUM(passage_count) AS passages FROM sources GROUP BY adapter ORDER BY adapter').all();
  const withWarnings = db.prepare('SELECT COUNT(*) AS n FROM sources WHERE warnings IS NOT NULL').get().n;
  return { ...totals, byClass, byAdapter, withWarnings };
}

module.exports = { SCHEMA_VERSION, textHash, openCorpus, indexedFiles, replaceSource, touchSource, removeSource, stats };
