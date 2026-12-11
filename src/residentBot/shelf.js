'use strict';

// The resident bot's shelf: the small, changing data that belongs to the bot
// rather than to the library, in its own SQLite file beside its profile.
// Unlike the corpus index it cannot be rebuilt, so it is the file to back up.
//
// documents  named texts the bot works from (its standing instructions,
//            examples, house rules), kept as numbered versions: saving adds
//            a version, the newest is the one in use, and going back means
//            saving an old text again, so nothing is ever overwritten
// gaps       what the library could not answer: a search that came back
//            thin, a quote that failed the check, a correction someone made.
//            A periodic review turns these into a list of sources to find.
// usage      one row per Claude API request: route, model, effort, tokens
//            and cost, never message text (src/residentBot/budget.js)

const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;
const GAP_KINDS = ['thin', 'rejected_quote', 'correction', 'missing_source'];
const MAX_DOCUMENT = 200_000;

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      version INTEGER NOT NULL,
      body TEXT NOT NULL,
      note TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (name, version)
    );
    CREATE TABLE IF NOT EXISTS gaps (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      query TEXT,
      detail TEXT,
      at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT,
      resolution TEXT
    );
    CREATE INDEX IF NOT EXISTS gaps_open ON gaps(resolved_at, at);
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY,
      at TEXT NOT NULL,
      route TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      outcome TEXT,
      conversation TEXT
    );
    CREATE INDEX IF NOT EXISTS usage_at ON usage(at);
  `);
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
}

function openShelf(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  createSchema(db);
  const version = parseInt(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, 10);
  if (version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`${file} is from a different version of the shelf (${version || 'unknown'}, expected ${SCHEMA_VERSION})`);
  }
  return db;
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

// Save body as the next version of name; returns that version number.
// Saving the same text as the newest version adds nothing.
function putDocument(db, name, body, { by = null, note = null } = {}) {
  if (!NAME_RE.test(name)) throw new Error('a document name is 1 to 64 lower-case letters, digits, dots, dashes or underscores');
  if (typeof body !== 'string' || !body.trim()) throw new Error('a document needs text');
  if (body.length > MAX_DOCUMENT) throw new Error(`a document holds at most ${MAX_DOCUMENT} characters`);
  // Immediate: take the write lock before reading the newest version, so a
  // save from another connection (the bot and an admin CLI on one file)
  // waits out the busy timeout instead of failing this one partway through.
  return db.transaction(() => {
    const last = db.prepare('SELECT version, body FROM documents WHERE name = ? ORDER BY version DESC LIMIT 1').get(name);
    if (last && last.body === body) return last.version;
    const version = last ? last.version + 1 : 1;
    db.prepare('INSERT INTO documents (name, version, body, note, created_by) VALUES (?, ?, ?, ?, ?)').run(name, version, body, note, by);
    return version;
  }).immediate();
}

// The newest version of name, or the version asked for; null if none.
function getDocument(db, name, { version = null } = {}) {
  const row = version === null
    ? db.prepare('SELECT name, version, body, note, created_by, created_at FROM documents WHERE name = ? ORDER BY version DESC LIMIT 1').get(name)
    : db.prepare('SELECT name, version, body, note, created_by, created_at FROM documents WHERE name = ? AND version = ?').get(name, version);
  return row || null;
}

// Every document with its newest version number and how many it has.
function listDocuments(db) {
  return db.prepare(`SELECT name, MAX(version) AS version, COUNT(*) AS versions, MAX(created_at) AS updated_at
    FROM documents GROUP BY name ORDER BY name`).all();
}

const MAX_DETAIL = 8000;

function logGap(db, { kind, query = null, detail = null }) {
  if (!GAP_KINDS.includes(kind)) throw new Error(`unknown gap kind "${kind}"`);
  const q = query === null ? null : String(query).slice(0, 2000);
  let d = detail === null ? null : JSON.stringify(detail);
  // Cut long details as text, so what is stored still parses. Wrapping the
  // text escapes its quotes and backslashes again, so keep the longest start
  // of it that still fits once wrapped.
  if (d && d.length > MAX_DETAIL) {
    let lo = 0;
    let hi = MAX_DETAIL - 100;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (JSON.stringify({ truncated: d.slice(0, mid) }).length <= MAX_DETAIL) lo = mid;
      else hi = mid - 1;
    }
    d = JSON.stringify({ truncated: d.slice(0, lo) });
  }
  return Number(db.prepare('INSERT INTO gaps (kind, query, detail) VALUES (?, ?, ?)').run(kind, q, d).lastInsertRowid);
}

// Open gaps (or all, with all: true), oldest first, optionally since a time
// (ISO, SQLite's "YYYY-MM-DD HH:MM:SS" in UTC, or a Date) and of one kind.
function listGaps(db, { all = false, since = null, kind = null, limit = 500 } = {}) {
  const where = [];
  const args = [];
  if (!all) where.push('resolved_at IS NULL');
  if (since) {
    // Gaps are stamped in SQLite's form, which does not compare as text with
    // an ISO time: "2026-12-11 10:00:00" sorts before "2026-12-11T09:00:00Z",
    // because a space sorts before the T.
    const at = db.prepare('SELECT datetime(?) AS t').get(since instanceof Date ? since.toISOString() : String(since)).t;
    if (!at) throw new Error(`since "${since}" is not a time`);
    where.push('at >= ?');
    args.push(at);
  }
  if (kind) { where.push('kind = ?'); args.push(kind); }
  return db.prepare(`SELECT id, kind, query, detail, at, resolved_at, resolution FROM gaps ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at, id LIMIT ?`)
    .all(...args, limit).map(r => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null }));
}

function resolveGap(db, id, resolution) {
  return db.prepare("UPDATE gaps SET resolved_at = datetime('now'), resolution = ? WHERE id = ? AND resolved_at IS NULL").run(String(resolution || ''), id).changes === 1;
}

module.exports = { GAP_KINDS, openShelf, putDocument, getDocument, listDocuments, logGap, listGaps, resolveGap };
