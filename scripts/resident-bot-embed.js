#!/usr/bin/env node
'use strict';

// Embeds the passages of the library search index the resident bot's
// private profile names (libraryIndex in profile.json), so the bot can
// search it by meaning as well as by words.
//
//   node scripts/resident-bot-embed.js status [--profile <dir>]
//   node scripts/resident-bot-embed.js embed  [--profile <dir>] [--shelves a,b,...]
//
// embed works through the shelves whose vectors are missing or were made
// from an older build of the index, in the order --shelves gives (all of
// them by default). A shelf whose index was rebuilt is re-keyed: its stored
// vectors are matched to the new passages by text, and only new text is
// embedded. A run that stops resumes where it left off. It needs the
// embedding server running, for example:
//
//   llama-server -m <model>.gguf --embedding --host 127.0.0.1 --port 8091 \
//     -ngl 99 -fa on -c 8192 -np 4 -b 2048 -ub 2048 --cors-origins http://none.invalid
//
// The index is only read. Safe to run while Haven is up.

const USAGE = 'Usage: resident-bot-embed.js status|embed [--profile <dir>] [--shelves a,b,...]';
const command = process.argv[2];
if (command !== 'status' && command !== 'embed') { console.error(USAGE); process.exit(1); }
const opts = {};
for (let i = 3; i < process.argv.length; i++) {
  const a = process.argv[i];
  const [name, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, null];
  if (name !== '--profile' && !(name === '--shelves' && command === 'embed')) { console.error(`unknown option ${a}\n${USAGE}`); process.exit(1); }
  const v = inline ?? process.argv[++i];
  if (!v) { console.error(`${name} needs a value\n${USAGE}`); process.exit(1); }
  opts[name] = v;
}

const { loadProfile, profileDir } = require('../src/residentBot/profile');
const { createEmbedder } = require('../src/residentBot/corpus/embedder');
const { createLibrarySearch } = require('../src/residentBot/corpus/librarySearch');
const { readMeta } = require('../src/residentBot/corpus/vectorStore');

const dir = require('path').resolve(opts['--profile'] || profileDir(require('../src/paths').DATA_DIR));
const profile = loadProfile(dir);
if (!profile) { console.error(`no profile.json in ${dir}`); process.exit(1); }
const li = profile.libraryIndex;
if (!li || !li.embedding) { console.error('profile.json has no libraryIndex.embedding section'); process.exit(1); }

const embedder = createEmbedder({ url: li.embedding.url, model: li.embedding.model, dims: li.embedding.dims });
const lib = createLibrarySearch({ indexPath: li.path, vectorDir: li.vectorDir, embedder, dims: li.embedding.dims, log: m => console.error(m) });
const shards = lib.index.manifest.shards;

if (command === 'status') {
  const stale = new Set(lib.stale());
  console.log(`index built ${lib.index.built}; vectors in ${li.vectorDir}`);
  for (const s of lib.index.shelves) {
    const m = readMeta(li.vectorDir, s);
    console.log(`  ${s.padEnd(26)} ${String(shards[s].n_chunks).padStart(8)} passages  ${stale.has(s) ? (m ? `stale (made from ${m.built})` : 'none') : 'fresh'}`);
  }
  lib.close();
} else {
  (async () => {
    if (!(await embedder.health())) throw new Error(`the embedding server at ${li.embedding.url} is not answering`);
    const want = opts['--shelves'] ? opts['--shelves'].split(',').map(s => s.trim()).filter(Boolean) : lib.index.shelves;
    const unknown = want.filter(s => !Object.hasOwn(shards, s));
    if (unknown.length) throw new Error(`no shelf ${unknown.join(', ')} in the index`);
    const t0 = Date.now();
    let last = 0;
    const done = await lib.refresh({
      shelves: want,
      onProgress(shelf, d, t) {
        if (Date.now() - last < 30_000 && d < t) return;
        last = Date.now();
        console.log(`${shelf}: ${d}/${t}`);
      },
    });
    for (const r of done) console.log(`${r.shelf}: ${r.n} passages, ${r.embedded} embedded, ${r.reused} reused`);
    console.log(`done in ${Math.round((Date.now() - t0) / 1000)} s; ${lib.stale().length} shelves still without fresh vectors`);
    lib.close();
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
