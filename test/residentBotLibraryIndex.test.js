'use strict';

// The resident bot's reader for an outside library search index
// (src/residentBot/corpus/libraryIndex.js), its passage vectors
// (vectorStore.js) and the hybrid search over both (librarySearch.js). Built
// from a made-up index in a temporary folder and a made-up embedder.
//
//   node --test test/residentBotLibraryIndex.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Database = require('better-sqlite3');
const { openLibraryIndex, fuse, ftsQuery, tokens } = require('../src/residentBot/corpus/libraryIndex');
const { buildShelf, loadShelf, searchShelf, quantize } = require('../src/residentBot/corpus/vectorStore');
const { createLibrarySearch, passageText } = require('../src/residentBot/corpus/librarySearch');
const { createEmbedder } = require('../src/residentBot/corpus/embedder');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'libidx-'));

// An index of shelves { name: [{ path, title, chunks: [{ text, loc }] }] }.
// Chunk ids run on across shelves in name order, as the real builder does.
function writeIndex(root, shelves, built = '2026-01-01 00:00 UTC', builtFor = {}) {
  fs.mkdirSync(path.join(root, 'shards'), { recursive: true });
  const manifest = { built, shards: {} };
  let id = 0;
  for (const name of Object.keys(shelves).sort()) {
    const file = path.join(root, 'shards', `${name}.sqlite`);
    fs.rmSync(file, { force: true });
    const db = new Database(file);
    db.exec(`CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT, title TEXT, sha1 TEXT);
      CREATE TABLE chunks (id INTEGER PRIMARY KEY, file_id INTEGER, ord INTEGER, start_line INTEGER, end_line INTEGER, loc TEXT, z BLOB);
      CREATE VIRTUAL TABLE fts USING fts5(text, meta, content='', tokenize='porter unicode61 remove_diacritics 2');`);
    const start = id;
    let fileId = 0;
    for (const f of shelves[name]) {
      db.prepare('INSERT INTO files VALUES (?, ?, ?, ?)').run(++fileId, f.path, f.title, 'x');
      f.chunks.forEach((c, ord) => {
        id++;
        db.prepare('INSERT INTO chunks VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, fileId, ord, ord * 10 + 1, ord * 10 + 5, c.loc || '', zlib.deflateSync(Buffer.from(c.text)));
        db.prepare('INSERT INTO fts (rowid, text, meta) VALUES (?, ?, ?)').run(id, c.text, `${f.title} ${c.loc || ''}`);
      });
    }
    db.close();
    manifest.shards[name] = { id_start: start, n_chunks: id - start, n_files: fileId, built: builtFor[name] || built };
  }
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(manifest));
}

// A made-up embedder: each word adds to one of 16 dimensions, so passages
// that share words point the same way.
function fakeEmbedder(model = 'fake-model') {
  const vec = (s) => {
    const v = new Float32Array(16);
    for (const w of tokens(s)) v[[...w].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 16, 7)] += 1;
    const n = Math.hypot(...v) || 1;
    return v.map(x => x / n);
  };
  const e = { model, calls: 0, embedded: 0 };
  e.passages = async (items) => { e.calls++; e.embedded += items.length; return items.map(p => vec(p.text)); };
  e.query = async q => vec(q);
  return e;
}

const LIB = {
  bible: [
    { path: 'bible/KJV/John.md', title: 'John (KJV)', chunks: [
      { text: 'For God so loved the world, that he gave his only begotten Son', loc: 'John 3:16' },
      { text: 'My sheep hear my voice, and none shall pluck them out of my hand', loc: 'John 10:27-28' },
    ] },
  ],
  early: [
    { path: 'early/Writer/Book.md', title: 'A Book', chunks: [
      { text: 'The lamp was lit so that the house might shine', loc: 'Chapter 54' },
      { text: 'The house had windows on every side', loc: 'Chapter 8' },
    ] },
    { path: 'early/Other/Letters.md', title: 'Letters', chunks: [{ text: 'A letter about the sheep of the flock', loc: 'Letter 1' }] },
  ],
  play: [{ path: 'play/Plan.md', title: 'Plan', chunks: [{ text: 'Answer the claim that the sheep can be plucked away', loc: '' }] }],
  drafts: [{ path: 'drafts/Reply.md', title: 'Draft', chunks: [{ text: 'A draft reply about sheep', loc: '' }] }],
};

test('words are split and folded as the index builder does, and an all-stop-word query keeps its words', () => {
  assert.deepEqual(tokens('Θεὸς ἦν ὁ Λόγος, don’t'), ['θεοσ', 'ην', 'ο', 'λογοσ', "don't"]);
  assert.equal(ftsQuery('the Son of the Father'), '"son" OR "father"');
  assert.equal(ftsQuery('who is he'), '"who" OR "is" OR "he"');
  assert.equal(ftsQuery('...'), null);
});

test('keyword search reads every shelf, scales by shelf size and filters files; chunks come back with their place', () => {
  const root = tmp();
  writeIndex(root, LIB);
  const idx = openLibraryIndex(root);
  const hits = idx.searchWords('sheep pluck hand');
  assert.ok(hits.length >= 3);
  assert.ok(hits.every(h => /sheep|pluck|hand/i.test(idx.chunk(h.id).text)));
  assert.ok(hits.some(h => idx.chunk(h.id).path === 'bible/KJV/John.md'));
  const noPlay = idx.searchWords('sheep', { keep: p => !p.startsWith('play/') && !p.startsWith('drafts/') });
  assert.ok(noPlay.every(h => !/^(play|drafts)\//.test(idx.chunk(h.id).path)));
  const ch = idx.chunk(hits.find(h => idx.chunk(h.id).path === 'bible/KJV/John.md').id);
  assert.deepEqual([ch.shelf, ch.loc, ch.startLine, ch.endLine], ['bible', 'John 10:27-28', 11, 15]);
  assert.deepEqual(idx.neighbours(ch, 1).map(c => c.loc), ['John 3:16', 'John 10:27-28']);
  assert.equal(idx.chunk(9999), null);
  idx.close();
});

test('reciprocal rank fusion weighs the lists and keeps each hit\'s ranks', () => {
  const a = { shelf: 's', id: 1 }; const b = { shelf: 's', id: 2 }; const c = { shelf: 't', id: 3 };
  const out = fuse({ words: [a, b], meaning: [c, b] }, 3);
  assert.deepEqual(out.map(h => h.id), [2, 1, 3]);
  assert.deepEqual(out[0].ranks, { words: 2, meaning: 2 });
});

test('vectors are built per shelf, searched by cosine, and a rebuilt index is re-keyed by text with only new text embedded', async () => {
  const root = tmp(); const vdir = tmp();
  writeIndex(root, LIB);
  let idx = openLibraryIndex(root);
  const emb = fakeEmbedder();
  const r1 = await buildShelf({ dir: vdir, index: idx, shelf: 'early', embedder: emb, dims: 16, passageText, batch: 2, concurrency: 2 });
  assert.deepEqual(r1, { embedded: 3, reused: 0, n: 3 });
  const sv = loadShelf(vdir, 'early');
  assert.equal(sv.meta.built, '2026-01-01 00:00 UTC');
  const top = searchShelf(sv, await emb.query('the lamp was lit so the house might shine'), 2);
  assert.equal(idx.chunk(top[0].id).loc, 'Chapter 54');
  assert.ok(top[0].score > top[1].score && top[0].score <= 1.0001);
  idx.close();

  // A rebuild that adds a passage in front renumbers every chunk.
  const lib2 = { ...LIB, early: [{ ...LIB.early[0], chunks: [{ text: 'A new preface', loc: 'Preface' }, ...LIB.early[0].chunks] }, LIB.early[1]] };
  writeIndex(root, lib2, '2026-02-01 00:00 UTC');
  idx = openLibraryIndex(root);
  const r2 = await buildShelf({ dir: vdir, index: idx, shelf: 'early', embedder: emb, dims: 16, passageText });
  assert.deepEqual(r2, { embedded: 1, reused: 3, n: 4 });
  const sv2 = loadShelf(vdir, 'early');
  assert.equal(sv2.meta.built, '2026-02-01 00:00 UTC');
  const top2 = searchShelf(sv2, await emb.query('the lamp was lit so the house might shine'), 1);
  assert.equal(idx.chunk(top2[0].id).loc, 'Chapter 54', 'the reused vector sits under the new chunk id');
  idx.close();
});

test('an embedding run that stops resumes where it left off', async () => {
  const root = tmp(); const vdir = tmp();
  const six = Array.from({ length: 6 }, (_, i) => ({ text: `passage number ${i}`, loc: `${i}` }));
  writeIndex(root, { early: [{ path: 'early/Six.md', title: 'Six', chunks: six }] });
  const idx = openLibraryIndex(root);
  const emb = fakeEmbedder();
  let fail = true;
  const flaky = { model: emb.model, query: emb.query, passages: async (items) => { if (fail && emb.embedded >= 4) throw new Error('server went away'); return emb.passages(items); } };
  // Pages of batch * concurrency * 4 = 4 chunks: the first is written before the failure.
  await assert.rejects(buildShelf({ dir: vdir, index: idx, shelf: 'early', embedder: flaky, dims: 16, passageText, batch: 1, concurrency: 1 }), /went away/);
  assert.equal(fs.statSync(path.join(vdir, 'early.part.ids')).size, 4 * 4, 'the first page is kept');
  fail = false;
  const before = emb.embedded;
  const r = await buildShelf({ dir: vdir, index: idx, shelf: 'early', embedder: flaky, dims: 16, passageText, batch: 1, concurrency: 1 });
  assert.equal(r.n, 6);
  assert.deepEqual([...loadShelf(vdir, 'early').ids], [1, 2, 3, 4, 5, 6]);
  assert.equal(emb.embedded - before, 2, 'only the rest is embedded');
  assert.ok(!fs.existsSync(path.join(vdir, 'early.part.ids')));
  idx.close();
});

test('int8 vectors keep their direction', () => {
  const v = Float32Array.from([0.6, -0.8, 0, 0.001]);
  const { q, scale } = quantize(v);
  assert.equal(q[1], -127);
  assert.ok(Math.abs(q[0] * scale - 0.6) < 0.01);
});

test('hybrid search fuses words and meaning, and a shelf rebuilt under it falls back to words until it is re-keyed', async () => {
  const root = tmp(); const vdir = tmp();
  writeIndex(root, LIB);
  const emb = fakeEmbedder();
  const lib = createLibrarySearch({ indexPath: root, vectorDir: vdir, embedder: emb, dims: 16 });
  assert.deepEqual(lib.stale(), ['bible', 'drafts', 'early', 'play']);
  await lib.refresh();
  assert.deepEqual(lib.stale(), []);
  let r = await lib.search('lamp shine', { n: 3 });
  assert.equal(r.meaning, true);
  assert.equal(lib.chunk(r.hits[0].id).loc, 'Chapter 54');
  assert.ok(r.hits[0].ranks.words && r.hits[0].ranks.meaning);

  // The builder rebuilds one shelf: only it goes stale.
  writeIndex(root, LIB, '2026-03-01 00:00 UTC', { bible: '2026-01-01 00:00 UTC', drafts: '2026-01-01 00:00 UTC', play: '2026-01-01 00:00 UTC' });
  r = await lib.search('lamp shine', { n: 3 });
  assert.deepEqual(r.staleShelves, ['early']);
  assert.ok(r.hits.every(h => h.shelf !== 'early' || !h.ranks.meaning));
  const done = await lib.refresh();
  assert.deepEqual(done.map(d => [d.shelf, d.embedded, d.reused]), [['early', 0, 3]]);
  r = await lib.search('lamp shine', { n: 3 });
  assert.deepEqual(r.staleShelves, []);
  lib.close();
});

test('the embedder adds each model family\'s prompts, cuts vectors to size and retries a text too long for the server', async () => {
  const seen = [];
  const realFetch = global.fetch;
  global.fetch = async (url, init) => {
    const { input } = JSON.parse(init.body);
    seen.push(input);
    if (input.length > 1 && input.some(t => t.length > 100)) {
      return new Response(JSON.stringify({ error: { code: 500, message: 'input (3357 tokens) is too large to process. increase the physical batch size (current batch size: 2048)' } }), { status: 500 });
    }
    if (input.some(t => t.length > 100)) {
      return new Response(JSON.stringify({ error: { code: 400, type: 'exceed_context_size_error', n_prompt_tokens: 4000, n_ctx: 2000, message: 'too long' } }), { status: 400 });
    }
    return new Response(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: [3, 4, 12, 0] })) }));
  };
  try {
    const g = createEmbedder({ url: 'http://127.0.0.1:1', model: 'embeddinggemma-300M', dims: 2 });
    const q = await g.query('why');
    assert.equal(seen[0][0], 'task: search result | query: why');
    assert.deepEqual([...q].map(x => +x.toFixed(2)), [0.6, 0.8]);
    seen.length = 0;
    const vs = await g.passages([{ text: 'short', title: 'T' }, { text: 'x'.repeat(200), title: '' }]);
    assert.equal(vs.length, 2);
    assert.equal(seen[0][0], 'title: T | text: short');
    assert.ok(seen.at(-1)[0].length < 150, 'the long text is cut and retried alone');
    const qw = createEmbedder({ url: 'http://127.0.0.1:1', model: 'Qwen3-Embedding-0.6B' });
    seen.length = 0;
    await qw.query('why');
    assert.match(seen[0][0], /^Instruct: .*\nQuery:why$/);
    assert.throws(() => createEmbedder({ url: 'http://127.0.0.1:1', model: 'mystery' }), /no prompt format/);
  } finally {
    global.fetch = realFetch;
  }
});

test('a shelf\'s vectors carry its own stamp, so a partial rebuild leaves the other shelves\' vectors fresh after a restart', async () => {
  const root = tmp(); const vdir = tmp();
  writeIndex(root, LIB, '2026-03-01 00:00 UTC', { bible: '2026-01-01 00:00 UTC' });
  const emb = fakeEmbedder();
  let lib = createLibrarySearch({ indexPath: root, vectorDir: vdir, embedder: emb, dims: 16 });
  await lib.refresh();
  lib.close();
  lib = createLibrarySearch({ indexPath: root, vectorDir: vdir, embedder: emb, dims: 16 });
  assert.deepEqual(lib.stale(), []);
  lib.close();
});

test('a resumed run keeps only rows every file holds in full', async () => {
  const root = tmp(); const vdir = tmp();
  const six = Array.from({ length: 6 }, (_, i) => ({ text: `passage number ${i}`, loc: `${i}` }));
  writeIndex(root, { early: [{ path: 'early/Six.md', title: 'Six', chunks: six }] });
  const idx = openLibraryIndex(root);
  const emb = fakeEmbedder();
  // A run that wrote ids for 4 rows and was cut off before the rest.
  fs.writeFileSync(path.join(vdir, 'early.part.json'), JSON.stringify({ built: '2026-01-01 00:00 UTC', model: emb.model, dims: 16 }));
  const ids = Buffer.alloc(16); [1, 2, 3, 4].forEach((v, i) => ids.writeUInt32LE(v, i * 4));
  fs.writeFileSync(path.join(vdir, 'early.part.ids'), ids);
  for (const e of ['i8', 'scale', 'hash']) fs.writeFileSync(path.join(vdir, `early.part.${e}`), Buffer.alloc(0));
  const r = await buildShelf({ dir: vdir, index: idx, shelf: 'early', embedder: emb, dims: 16, passageText });
  assert.deepEqual(r, { embedded: 6, reused: 0, n: 6 });
  const sv = loadShelf(vdir, 'early');
  assert.ok([...sv.scale].every(x => x > 0));
  idx.close();
});

test('asking for more dimensions than the model gives is an error, not an empty meaning list', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url, init) => new Response(JSON.stringify({ data: JSON.parse(init.body).input.map((t, index) => ({ index, embedding: [1, 0, 0, 0] })) }));
  try {
    const e = createEmbedder({ url: 'http://127.0.0.1:1', model: 'embeddinggemma', dims: 8 });
    await assert.rejects(e.query('x'), /gives 4 dimensions, fewer than the 8/);
  } finally {
    global.fetch = realFetch;
  }
});

test('the file filter runs inside the keyword query, so kept passages ranked below many dropped ones still come back', () => {
  const root = tmp();
  const many = Array.from({ length: 300 }, (_, i) => ({ text: `sheep sheep sheep ${i}` }));
  writeIndex(root, { shelf: [{ path: 'shelf/Noise.md', title: 'Noise', chunks: many }, { path: 'shelf/Kept.md', title: 'Kept', chunks: [{ text: 'a sheep once' }] }] });
  const idx = openLibraryIndex(root);
  const hits = idx.searchWords('sheep', { keep: p => p === 'shelf/Kept.md' });
  assert.deepEqual(hits.map(h => idx.chunk(h.id).text), ['a sheep once']);
  idx.close();
});

test('a shard whose chunk ids do not match the manifest is left out', () => {
  const root = tmp();
  writeIndex(root, LIB);
  const m = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  m.shards.early.n_chunks += 1;
  fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(m));
  const idx = openLibraryIndex(root);
  assert.ok(!idx.shelves.includes('early'));
  assert.equal(idx.unavailable[0].shelf, 'early');
  assert.ok(idx.searchWords('lamp shine').every(h => h.shelf !== 'early'));
  idx.close();
});
