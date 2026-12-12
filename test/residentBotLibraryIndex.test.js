'use strict';

// The resident bot's reader for an outside library search index
// (src/residentBot/corpus/libraryIndex.js), its passage vectors
// (vectorStore.js), the hybrid search over both (librarySearch.js) and the
// search and read tools on top of it (tools.js). Built from a made-up index
// in a temporary folder and a made-up embedder.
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
const { normalizeProfile } = require('../src/residentBot/profile');
const { openCorpus } = require('../src/residentBot/corpus/store');
const { createTools } = require('../src/residentBot/tools');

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

// The library files behind an index, each with a title and a source line,
// so the tools can judge them as ingest would.
function writeLibrary(root, shelves, sourceLine = 'Public domain.') {
  for (const files of Object.values(shelves)) {
    for (const f of files) {
      const abs = path.join(root, f.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `# ${f.title}\n\n*${f.source || sourceLine}*\n\n${f.chunks.map(c => c.text).join('\n\n')}\n`);
    }
  }
}

const FATHERS = {
  notes: [{ path: 'notes/ByVerse/John.md', title: 'John by verse', chunks: [
    { text: 'The Son is equal in nature, less in the form of a servant', loc: 'John 14:28 · Ann Writer (430) · First Work · [note]' },
    { text: 'The Son is a creature and less than the Father', loc: 'John 14:28 · Bob Later (336) · Second Work · [doubtful at first]' },
    { text: 'The Father greater as the source, said the newer writer', loc: 'John 14:28 · Cy Newer (1950) · Essays' },
  ] }],
};

function toolsSetup(extraShelves = {}, profileExtra = {}) {
  const root = tmp(); const vdir = tmp(); const lib = tmp();
  const shelves = { ...LIB, ...FATHERS, ...extraShelves };
  writeIndex(root, shelves);
  writeLibrary(lib, shelves);
  const profile = normalizeProfile({
    name: 'Tester',
    library: {
      path: lib, skip: ['drafts'], classes: { playbook: ['play'], witness: ['early/Other'] },
      studyCopyPhrases: ['study copy'], openPhrases: ['Public domain'], defaultRights: 'study', ocrPhrases: ['OCR'],
      adapters: [{ match: 'notes/ByVerse', adapter: 'verse-commentary', tagClasses: { witness: ['doubtful'] }, studyAuthors: ['Cy Newer'] }],
      ...profileExtra,
    },
    libraryIndex: { path: root, embedding: { url: 'http://127.0.0.1:1', model: 'fake-model', dims: 16 } },
  }, tmp());
  const emb = fakeEmbedder();
  const search = createLibrarySearch({ indexPath: root, vectorDir: vdir, embedder: emb, dims: 16 });
  const db = openCorpus(':memory:');
  return { root, vdir, lib, shelves, profile, emb, search, db };
}

test('the tools search the index under the profile\'s skip and class rules and read its passages by "c" ids', async () => {
  const { profile, search: lib, db, root } = toolsSetup();
  assert.match(profile.libraryIndex.vectorDir, /vectors\/fake-model-16$/);
  assert.equal(profile.libraryIndex.path, root);
  await lib.refresh();
  // The corpus index's row wins over the file's own header.
  db.prepare(`INSERT INTO sources (path, shelf, title, class, rights, ocr, adapter, bytes, mtime_ms, sha256)
    VALUES ('early/Writer/Book.md', 'early', 'x', 'ours', 'open', 1, 'prose', 1, 1, 'h')`).run();
  const t = createTools(db, { library: lib, profile });
  const def = t.definitions.find(d => d.name === 'search_library');
  assert.ok(!('match' in def.input_schema.properties));

  const call = async (name, input) => JSON.parse(await t.execute(name, input));
  const r = await call('search_library', { query: 'sheep' });
  const files = r.results.map(x => x.file);
  assert.ok(files.includes('bible/KJV/John.md'));
  assert.ok(!files.some(f => /^(play|drafts)\//.test(f)), 'no playbook or skipped file');
  const letter = r.results.find(x => x.file === 'early/Other/Letters.md');
  assert.match(letter.use, /other side/);
  assert.equal(letter.quoting, 'free to quote', 'from the file\'s own source line where the corpus index has no row');
  const only = await call('search_library', { query: 'sheep', classes: ['witness'] });
  assert.ok(only.results.some(x => x.file === 'early/Other/Letters.md'));
  assert.ok(only.results.every(x => /other side/.test(x.use)));

  const a = await call('search_library', { query: 'lamp shine', shelf: 'early' });
  const hit = a.results.find(x => /Chapter 54/.test(x.cite));
  assert.match(hit.id, /^c\d+$/);
  assert.equal(hit.cite, 'A Book, Chapter 54');
  assert.equal(hit.lines, '1-5');
  assert.equal(hit.quoting, 'free to quote');
  assert.match(hit.scan, /scanned/);
  const read = await call('read_passage', { id: hit.id, context: 3 });
  assert.equal(read.passage.text, 'The lamp was lit so that the house might shine');
  assert.deepEqual(read.after.map(x => x.cite), ['A Book, Chapter 8']);
  const play = (await lib.search('plucked away', { n: 10 })).hits.find(h => h.chunk.path.startsWith('play/'));
  await assert.rejects(t.execute('read_passage', { id: `c${play.id}` }), /no passage/);
  await assert.rejects(t.execute('read_passage', { id: 'x1' }), /such as "1234" or "c1234"/);

  const shown = t.shown();
  assert.ok(shown.some(p => p.id === hit.id && p.sourceId === 'early/1' && p.ord === 0));
  lib.close();
});

test('an excerpt filed under a verse takes its class and rights from its own writer and tags', async () => {
  const { profile, search: lib, db } = toolsSetup();
  const t = createTools(db, { library: lib, profile });
  const call = async (name, input) => JSON.parse(await t.execute(name, input));
  const r = await call('search_library', { query: 'Son Father greater less', shelf: 'notes' });
  const by = name => r.results.find(x => x.cite.includes(name));
  assert.match(by('Ann Writer').use, /our side/);
  assert.equal(by('Ann Writer').quoting, 'free to quote');
  assert.match(by('Bob Later').use, /other side/, 'a doubtful tag makes the excerpt a witness');
  assert.equal(by('Cy Newer').quoting, 'brief quotations only', 'a study author is quoted briefly');
  const ours = await call('search_library', { query: 'Son Father greater less', shelf: 'notes', classes: ['ours'] });
  assert.ok(ours.results.length && ours.results.every(x => !x.cite.includes('Bob Later')));
  lib.close();
});

test('files ingest would refuse stay hidden: a symbolic link, a hidden folder, a file gone from the library', async () => {
  const extra = {
    linked: [{ path: 'linked/Real.md', title: 'Linked', chunks: [{ text: 'sheep through a link' }] }],
    hidden: [{ path: 'hidden/.secret/Note.md', title: 'Hidden', chunks: [{ text: 'sheep in a hidden folder' }] }],
    gone: [{ path: 'gone/Missing.md', title: 'Missing', chunks: [{ text: 'sheep in a deleted file' }] }],
  };
  const { profile, search: lib, db, lib: libRoot } = toolsSetup(extra);
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'Real.md'), '# Linked\n\n*Public domain.*\n\nsheep through a link\n');
  fs.rmSync(path.join(libRoot, 'linked/Real.md'));
  fs.symlinkSync(path.join(outside, 'Real.md'), path.join(libRoot, 'linked/Real.md'));
  fs.rmSync(path.join(libRoot, 'gone/Missing.md'));
  const t = createTools(db, { library: lib, profile });
  const r = JSON.parse(await t.execute('search_library', { query: 'sheep' }));
  assert.ok(r.results.length);
  assert.ok(!r.results.some(x => /^(linked|hidden|gone)\//.test(x.file)));
  lib.close();
});

test('a rebuild during a search never lets a skipped file through, nor reads old ids against the new build', async () => {
  const { profile, search: lib, db, root, shelves, emb } = toolsSetup();
  await lib.refresh();
  const t = createTools(db, { library: lib, profile });
  // The draft shelf grows during the query, so every later id moves.
  const grown = { ...shelves, drafts: [{ ...shelves.drafts[0], chunks: [{ text: 'secret draft one' }, { text: 'secret draft two' }, { text: 'secret draft three' }] }] };
  const query = emb.query;
  let once = true;
  emb.query = async (q) => {
    if (once) { once = false; writeIndex(root, grown, '2026-05-01 00:00 UTC'); await lib.search('anything'); }
    return query(q);
  };
  const r = JSON.parse(await t.execute('search_library', { query: 'sheep pluck hand' }));
  assert.ok(r.results.length);
  assert.ok(r.results.every(x => !/^drafts\//.test(x.file) && !/secret/.test(x.text)));
  assert.ok(r.results.some(x => x.file === 'bible/KJV/John.md'));
  lib.close();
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
