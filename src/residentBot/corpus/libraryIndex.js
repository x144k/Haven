'use strict';

// A reader for a library search index built outside Haven: one SQLite file
// per shelf (a top-level folder of the library) under shards/, described by
// manifest.json. Each shard holds
//   files (id, path, title, sha1)
//   chunks (id, file_id, ord, start_line, end_line, loc, z)   z: zlib text
//   fts                                                       contentless FTS5,
//                                                             rowid = chunk id
// Chunk ids are unique across shelves: a shelf's run starts after
// manifest.shards[shelf].id_start. The index is read only. Its builder may
// replace it at any time (manifest.built changes), so callers check
// builtNow() and reopen. Every shard is opened at once and checked against
// the manifest: the builder deletes and rewrites shards before it rewrites
// the manifest, and an open file keeps the build it was opened on, so a
// reader never mixes a new shard with an old manifest. A shard whose chunk
// ids do not match the manifest (one rewritten in between) is left out until
// the next build.
//
// Keyword search follows the index's own tool: BM25 with the passage text
// weighted 1.0 and its title and location 0.5, every word OR'd, and each
// shelf's score scaled by ln(N all)/ln(N shelf), because FTS5 computes how
// rare a word is per shelf and would otherwise bury the small shelves.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');

const STOP = new Set(`a about above after again against all am an and any are as at be because been before being
below between both but by can could did do does doing down during each few for from further had has
have having he her here hers herself him himself his how i if in into is it its itself just me more most
my myself no nor not now of off on once only or other our ours ourselves out over own same she should so
some such than that the their theirs them themselves then there these they this those through to too
under until up very was we were what when where which while who whom why will with would you your yours
yourself yourselves thee thou thy thine ye unto hath doth shall upon also may might must one us`.split(/\s+/));

// Accents and points the index drops before it splits words: Latin, Cyrillic,
// Hebrew and Arabic combining marks.
const MARKS = /[̀-ͯ҃-҉֑-ׇؐ-ًؚ-ٟ]/g;
const WORD = /[\p{L}\p{Nl}\p{No}]+(?:'[\p{L}\p{Nl}\p{No}]+)*/gu;

function norm(s) {
  return String(s).normalize('NFD').replace(MARKS, '').replace(/[’ʼ]/g, "'").replace(/ς/g, 'σ').toLowerCase();
}

const tokens = s => norm(s).match(WORD) || [];

// Words longer than one letter and not on the stop list, once each, OR'd as
// FTS5 phrases. A query of nothing but stop words keeps them all.
const MAX_TERMS = 32;
function ftsQuery(q) {
  const all = tokens(q);
  let words = all.filter(t => !STOP.has(t) && t.length > 1);
  if (!words.length) words = all;
  words = [...new Set(words)].slice(0, MAX_TERMS);
  return words.length ? words.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ') : null;
}

// Reciprocal rank fusion of named ranked lists of { shelf, id }: each list
// adds weight / (k + rank). The index's own tool uses k = 20 and weighs
// its word-vector meaning list at 0.6; with a sentence-embedding model the
// meaning list is the stronger one, and equal weights did better on the
// index's test queries, both the tuning set and the held-out set.
const FUSE = { k: 20, weights: { words: 1.0, meaning: 1.0 } };
function fuse(lists, n, { k = FUSE.k, weights = FUSE.weights } = {}) {
  const score = new Map();
  for (const [name, list] of Object.entries(lists)) {
    const w = weights[name] ?? 1;
    list.forEach((h, i) => {
      const key = `${h.shelf}:${h.id}`;
      const e = score.get(key) || { shelf: h.shelf, id: h.id, score: 0, ranks: {} };
      e.score += w / (k + i + 1);
      e.ranks[name] = i + 1;
      score.set(key, e);
    });
  }
  return [...score.values()].sort((a, b) => b.score - a.score || a.id - b.id).slice(0, n);
}

function openLibraryIndex(root) {
  const manifestPath = path.join(root, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || typeof manifest.shards !== 'object' || !manifest.built) throw new Error(`${manifestPath} is not a library index manifest`);
  const listed = Object.keys(manifest.shards).sort();
  const total = listed.reduce((n, s) => n + manifest.shards[s].n_chunks, 0);
  const lnAll = Math.log(total + 2);
  const dbs = new Map();
  const stmts = new Map();
  const unavailable = [];
  for (const shelf of listed) {
    const { id_start: start, n_chunks: n } = manifest.shards[shelf];
    let d = null;
    try {
      d = new Database(path.join(root, 'shards', `${shelf}.sqlite`), { readonly: true, fileMustExist: true });
      const r = d.prepare('SELECT MIN(id) AS lo, MAX(id) AS hi, COUNT(*) AS n FROM chunks').get();
      if (r.n !== n || (n && (r.lo !== start + 1 || r.hi !== start + n))) throw new Error(`chunk ids ${r.lo}-${r.hi} (${r.n}) do not match the manifest`);
      dbs.set(shelf, d);
    } catch (e) {
      if (d) d.close();
      unavailable.push({ shelf, reason: e.message });
    }
  }
  const shelves = listed.filter(s => dbs.has(s));

  function db(shelf) {
    if (!dbs.has(shelf)) throw new Error(`no shelf "${shelf}" in the library index`);
    return dbs.get(shelf);
  }

  function prep(shelf, key, sql) {
    const k = `${shelf}\0${key}`;
    if (!stmts.has(k)) stmts.set(k, db(shelf).prepare(sql));
    return stmts.get(k);
  }

  const shelfOf = id => shelves.find(s => id > manifest.shards[s].id_start && id <= manifest.shards[s].id_start + manifest.shards[s].n_chunks) || null;

  const CHUNK = `SELECT c.id, c.file_id, c.ord, c.start_line, c.end_line, c.loc, c.z, f.path, f.title
    FROM chunks c JOIN files f ON f.id = c.file_id`;
  const shape = (shelf, r) => r && ({
    shelf, id: r.id, fileId: r.file_id, ord: r.ord, startLine: r.start_line, endLine: r.end_line,
    loc: r.loc || '', path: r.path, title: r.title, text: zlib.inflateSync(r.z).toString('utf8'),
  });

  // One chunk by id, or null.
  function chunk(id, shelf = shelfOf(id)) {
    if (!shelf) return null;
    return shape(shelf, prep(shelf, 'chunk', `${CHUNK} WHERE c.id = ?`).get(id));
  }

  // A chunk with up to n neighbours on each side in its file.
  function neighbours(ch, n) {
    return prep(ch.shelf, 'near', `${CHUNK} WHERE c.file_id = ? AND c.ord BETWEEN ? AND ? ORDER BY c.ord`)
      .all(ch.fileId, ch.ord - n, ch.ord + n).map(r => shape(ch.shelf, r));
  }

  // The ids of a shelf's files whose path keep() accepts.
  function fileIds(shelf, keep) {
    return prep(shelf, 'files', 'SELECT id, path FROM files').all().filter(f => keep(f.path)).map(f => f.id);
  }

  // The file id of a chunk.
  function chunkFile(id, shelf = shelfOf(id)) {
    const r = shelf && prep(shelf, 'fileOf', 'SELECT file_id FROM chunks WHERE id = ?').get(id);
    return r ? r.file_id : null;
  }

  // Keyword search: the best k { shelf, id, score } over shelves, ranked by
  // scaled BM25. keep(path), when given, filters files, inside the query so
  // that k passages come back however many of the best matches it drops.
  function searchWords(q, { shelves: want = shelves, k = 60, keep = null } = {}) {
    const match = ftsQuery(q);
    if (!match) return [];
    const hits = [];
    for (const shelf of want.filter(s => dbs.has(s))) {
      const scale = lnAll / Math.log(manifest.shards[shelf].n_chunks + 2);
      let rows;
      if (keep) {
        const ids = fileIds(shelf, keep);
        rows = !ids.length ? [] : prep(shelf, 'wordsKeep', `SELECT fts.rowid AS id, bm25(fts, 1.0, 0.5) AS s FROM fts
          JOIN chunks c ON c.id = fts.rowid WHERE fts MATCH ? AND c.file_id IN (SELECT value FROM json_each(?)) ORDER BY s LIMIT ?`).all(match, JSON.stringify(ids), k);
      } else {
        rows = prep(shelf, 'words', 'SELECT rowid AS id, bm25(fts, 1.0, 0.5) AS s FROM fts WHERE fts MATCH ? ORDER BY s LIMIT ?').all(match, k);
      }
      for (const r of rows) hits.push({ shelf, id: r.id, score: -r.s * scale });
    }
    return hits.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, k);
  }

  // The shelf's chunks as { id, text, title, loc }, in id order, a page at a
  // time, for embedding.
  function* chunks(shelf, { page = 2000 } = {}) {
    const stmt = prep(shelf, 'scan', 'SELECT c.id, c.loc, c.z, f.title, f.path FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id > ? ORDER BY c.id LIMIT ?');
    let last = 0;
    for (;;) {
      const rows = stmt.all(last, page);
      if (!rows.length) return;
      for (const r of rows) yield { id: r.id, loc: r.loc || '', title: r.title || '', path: r.path, text: zlib.inflateSync(r.z).toString('utf8') };
      last = rows[rows.length - 1].id;
    }
  }

  // The build stamp as it is on disk now; it differs from manifest.built
  // once the index has been rebuilt under us.
  function builtNow() {
    try { return JSON.parse(fs.readFileSync(manifestPath, 'utf8')).built; } catch { return null; }
  }

  function close() {
    for (const d of dbs.values()) d.close();
    dbs.clear();
    stmts.clear();
  }

  return { root, manifest, built: manifest.built, shelves, unavailable, shelfOf, chunk, chunkFile, neighbours, fileIds, searchWords, chunks, builtNow, close };
}

module.exports = { openLibraryIndex, fuse, FUSE, tokens, norm, ftsQuery };
