#!/usr/bin/env node
'use strict';

// Builds and inspects the resident bot's corpus index, from the library its
// private profile names (see src/residentBot/profile.js).
//
//   node scripts/resident-bot-corpus.js ingest   [--profile <dir>] [--only <path>]... [--dry-run] [--force]
//   node scripts/resident-bot-corpus.js stats    [--profile <dir>]
//   node scripts/resident-bot-corpus.js warnings [--profile <dir>] [--limit <n>]
//
// --profile is the folder holding profile.json; it defaults to resident-bot/
// in Haven's data folder (HAVEN_DATA_DIR, then the usual location). ingest
// reads only files that changed, or whose parsing rule changed, since the
// last run (--force reads them all) and never writes to the library. Safe
// to run while Haven is up. --dry-run reads the index but writes nothing,
// so it reports what a real run would do. --only limits a run to one folder
// or file of the library; give it once for each (a value is one path, commas
// and all). One that matches nothing is an error.

const fs = require('fs');
const path = require('path');

const USAGE = 'Usage: resident-bot-corpus.js ingest|stats|warnings [--profile <dir>] [--only <path>]... [--dry-run] [--force] [--limit <n>]';
// The options each command takes; true marks one that takes a value.
const OPTIONS = {
  ingest: { '--profile': true, '--only': true, '--dry-run': false, '--force': false },
  stats: { '--profile': true },
  warnings: { '--profile': true, '--limit': true },
};

function usage(message) {
  console.error(message ? `${message}\n${USAGE}` : USAGE);
  process.exit(1);
}

const command = process.argv[2];
if (!Object.hasOwn(OPTIONS, command)) usage();

// Every option is checked, so a misspelt one stops here rather than turning
// into a full, writing run. A value may follow as "--only x" or "--only=x",
// and every value of a repeated option is kept.
const opts = {};
for (let i = 3; i < process.argv.length; i++) {
  const a = process.argv[i];
  const eq = a.indexOf('=');
  const name = a.startsWith('--') && eq !== -1 ? a.slice(0, eq) : a;
  if (!Object.hasOwn(OPTIONS[command], name)) usage(`unknown option ${a} for ${command}`);
  if (!OPTIONS[command][name]) {
    if (name !== a) usage(`${name} takes no value`);
    opts[name] = true;
    continue;
  }
  const v = name !== a ? a.slice(eq + 1) : process.argv[++i];
  if (!v || (name === a && v.startsWith('--'))) usage(`${name} needs a value`);
  (opts[name] ||= []).push(v);
}
const arg = name => (opts[name] ? opts[name][opts[name].length - 1] : null);

const { loadProfile, profileDir } = require('../src/residentBot/profile');
const store = require('../src/residentBot/corpus/store');
const { ingest } = require('../src/residentBot/corpus/ingest');

// Haven's data folder is looked up only when no --profile is given, since
// loading paths.js creates it.
const dir = path.resolve(arg('--profile') || profileDir(require('../src/paths').DATA_DIR));

function main() {
  const profile = loadProfile(dir);
  if (!profile) throw new Error(`no profile.json in ${dir}`);

  if (command === 'ingest') {
    const dryRun = !!opts['--dry-run'];
    const force = !!opts['--force'];
    const only = opts['--only'] || [];
    // A dry run compares against the index as it is, read only; with no
    // index yet (no file, or an empty one), every file would be added.
    let db = null;
    if (!dryRun) db = store.openCorpus(profile.corpusPath);
    else if (fs.existsSync(profile.corpusPath) && fs.statSync(profile.corpusPath).size > 0) db = store.openCorpus(profile.corpusPath, { readonly: true });
    const started = Date.now();
    let n = 0;
    try {
      const { counts, problems } = ingest(profile, {
        db, only, dryRun, force,
        onFile: () => { if (++n % 500 === 0) process.stdout.write(`  ${n} files…\n`); },
      });
      const secs = Math.round((Date.now() - started) / 1000);
      console.log(`${dryRun ? 'Dry run: ' : ''}${counts.added} added, ${counts.updated} updated, ${counts.touched} touched, ${counts.unchanged} unchanged, ${counts.removed} removed, ${counts.failed} failed; ${counts.passages} passages written, in ${secs}s.`);
      // Links not followed are folded into one line, so they cannot crowd
      // out why a file failed.
      const links = problems.filter(p => p.link);
      const rest = problems.filter(p => !p.link);
      if (links.length) {
        const some = links.slice(0, 3).map(p => p.path).join(', ');
        console.log(`${links.length} link(s) not followed, so kept as they were: ${some}${links.length > 3 ? ', …' : ''}`);
      }
      if (rest.length) {
        console.log(`${rest.length} warning(s)${rest.length > 20 ? '; the first 20' : ''}:`);
        for (const p of rest.slice(0, 20)) console.log(`  ${p.path}: ${p.warning}`);
      }
      if (counts.failed) process.exitCode = 2;
    } finally {
      if (db) db.close();
    }
    return;
  }

  const db = store.openCorpus(profile.corpusPath, { readonly: true });
  try {
    if (command === 'stats') {
      const s = store.stats(db);
      console.log(`${s.sources} sources, ${s.passages} passages, ${s.withWarnings} with warnings.`);
      for (const r of s.byClass) console.log(`  class ${r.class}: ${r.sources} sources, ${r.passages} passages`);
      for (const r of s.byAdapter) console.log(`  adapter ${r.adapter}: ${r.sources} sources, ${r.passages} passages`);
    } else {
      const limit = parseInt(arg('--limit') || '50', 10);
      for (const r of db.prepare('SELECT path, warnings FROM sources WHERE warnings IS NOT NULL ORDER BY path LIMIT ?').all(limit)) {
        for (const w of JSON.parse(r.warnings)) console.log(`${r.path}: ${w}`);
      }
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`resident-bot-corpus: ${err.message}`);
  process.exit(1);
}
