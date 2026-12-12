'use strict';

// Hybrid search over a library index (libraryIndex.js): its keyword list
// fused with a meaning list from passage vectors kept in the bot's private
// folder (vectorStore.js) and a local embedding model (embedder.js).
//
// The index is rebuilt outside Haven, a shelf at a time, and chunk ids are
// stable only within one build of a shelf. So a shelf's vectors are used
// only while they were made from the shelf as it is now (same built stamp,
// first id and size). After a rebuild the shelf is searched by keywords
// alone until refresh() has re-keyed its vectors: matched to the new chunk
// ids by text, with only new text embedded. Every search checks the
// manifest's stamp (one small read) and reopens the index when it changed.

const { openLibraryIndex, fuse } = require('./libraryIndex');
const { loadShelf, buildShelf, searchShelf, readMeta } = require('./vectorStore');

// What a passage is embedded as: its text under its title and location.
const passageText = ch => ({ text: ch.text, title: ch.loc ? `${ch.title} · ${ch.loc}` : ch.title });

// Candidates each list contributes to the fusion.
const DEPTH = 60;

function createLibrarySearch({ indexPath, vectorDir = null, embedder = null, dims = null, log = () => {} }) {
  // One build of the index with the vectors fresh for it. A search or a
  // refresh holds the build it started on, so a rebuild found meanwhile
  // never changes the ids under it; an old build is closed when the last
  // one holding it lets go.
  const open = () => {
    const index = openLibraryIndex(indexPath);
    for (const u of index.unavailable) log(`library index: shelf ${u.shelf} left out: ${u.reason}`);
    const g = { index, vectors: new Map(), users: 0, retired: false };
    loadVectors(g);
    return g;
  };
  const shard = (g, shelf) => g.index.manifest.shards[shelf];
  const fresh = (g, meta, shelf) => !!meta && meta.built === shard(g, shelf).built && meta.idStart === shard(g, shelf).id_start
    && meta.nChunks === shard(g, shelf).n_chunks && meta.n === shard(g, shelf).n_chunks
    && (!embedder || meta.model === embedder.model) && (!dims || meta.dims === dims);

  function loadVectors(g) {
    if (!vectorDir || !embedder) return;
    for (const shelf of g.index.shelves) {
      if (!fresh(g, readMeta(vectorDir, shelf), shelf)) continue;
      try {
        g.vectors.set(shelf, loadShelf(vectorDir, shelf));
      } catch (e) {
        log(`library vectors for ${shelf} unreadable: ${e.message}`);
      }
    }
  }

  let current = open();
  let refreshing = null;

  const retire = (g) => {
    g.retired = true;
    if (!g.users) { g.index.close(); g.vectors.clear(); }
  };
  const release = (g) => { if (--g.users === 0 && g.retired) retire(g); };

  // Opens the index again when it was rebuilt; true when it did.
  function sync() {
    const now = current.index.builtNow();
    if (!now || now === current.index.built) return false;
    const old = current;
    current = open();
    retire(old);
    log(`library index rebuilt (${now}); vectors fresh for ${current.vectors.size} of ${current.index.shelves.length} shelves`);
    return true;
  }

  function acquire() {
    sync();
    current.users++;
    return current;
  }

  // Shelves with no fresh vectors.
  const stale = () => { sync(); return current.index.shelves.filter(s => !current.vectors.has(s)); };

  // Embeds or re-keys the stale shelves among `shelves` (all by default), in
  // the order given. One run at a time; a second call joins the first. A
  // rebuild during the run stops it after the shelf in hand, whose vectors
  // count only if that shelf was not rebuilt.
  function refresh({ shelves = null, onProgress = () => {}, batch, concurrency } = {}) {
    if (!vectorDir || !embedder || !dims) return Promise.reject(new Error('no vector folder, embedder or size set'));
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const g = acquire();
      const done = [];
      try {
        for (const shelf of (shelves || g.index.shelves).filter(s => g.index.shelves.includes(s) && !g.vectors.has(s))) {
          const r = await buildShelf({ dir: vectorDir, index: g.index, shelf, embedder, dims, passageText, batch, concurrency, onProgress: (d, t) => onProgress(shelf, d, t) });
          sync();
          if (current.index.shelves.includes(shelf) && fresh(current, readMeta(vectorDir, shelf), shelf)) {
            current.vectors.set(shelf, loadShelf(vectorDir, shelf));
            if (current !== g) g.vectors.set(shelf, current.vectors.get(shelf));
          }
          done.push({ shelf, ...r });
          if (current !== g) { log(`library index rebuilt while embedding ${shelf}; run again to re-key the rest`); break; }
        }
      } finally {
        release(g);
      }
      return done;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  // The best n chunks for query, each { shelf, id, score, ranks, chunk },
  // from the keyword list fused with the meaning list where vectors are
  // fresh. keep(path) filters files; shelves limits the search. The chunks
  // are read from the same build the ids came from.
  async function search(query, { n = 10, shelves = null, keep = null } = {}) {
    const g = acquire();
    try {
      const want = (shelves || g.index.shelves).filter(s => g.index.shelves.includes(s));
      const lists = { words: g.index.searchWords(query, { shelves: want, k: DEPTH, keep }) };
      const withVectors = want.filter(s => g.vectors.has(s));
      if (withVectors.length) {
        let q = null;
        try {
          q = await embedder.query(query);
        } catch (e) {
          log(`library meaning search skipped: ${e.message}`);
        }
        if (q) {
          const hits = [];
          for (const shelf of withVectors) {
            const allowed = keep ? new Set(g.index.fileIds(shelf, keep)) : null;
            const keepId = allowed ? (id) => allowed.has(g.index.chunkFile(id, shelf)) : null;
            for (const h of searchShelf(g.vectors.get(shelf), q, DEPTH, keepId)) hits.push({ shelf, ...h });
            // A shelf scan takes up to a tenth of a second or so; let Haven's
            // other work in between.
            await new Promise(setImmediate);
          }
          lists.meaning = hits.sort((a, b) => b.score - a.score).slice(0, DEPTH);
        }
      }
      const hits = fuse(lists, n).map(h => ({ ...h, chunk: g.index.chunk(h.id, h.shelf) })).filter(h => h.chunk);
      return { hits, meaning: !!lists.meaning, staleShelves: want.filter(s => !g.vectors.has(s)) };
    } finally {
      release(g);
    }
  }

  return {
    get index() { sync(); return current.index; },
    search, refresh, stale, sync,
    // A chunk by id, and its neighbours, in the current build.
    chunk: (id) => { sync(); return current.index.chunk(id); },
    neighbours: (ch, k) => current.index.neighbours(ch, k),
    close() { retire(current); },
  };
}

module.exports = { createLibrarySearch, passageText };
