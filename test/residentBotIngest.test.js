'use strict';

// Building the resident bot's corpus index from a library folder
// (src/residentBot/corpus/ingest.js): skip rules, classes and header flags,
// reading only what changed, dropping files that left, never following
// links but keeping what was indexed under them, going on past a file that
// fails, and refusing to empty the index when the library is missing or
// goes during the run.
//
//   node --test test/residentBotIngest.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeProfile } = require('../src/residentBot/profile');
const { openCorpus, stats } = require('../src/residentBot/corpus/store');
const { ingest } = require('../src/residentBot/corpus/ingest');

function setup(t) {
  const lib = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-lib-'));
  t.after(() => fs.rmSync(lib, { recursive: true, force: true }));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(lib, rel)), { recursive: true });
    fs.writeFileSync(path.join(lib, rel), text);
  };
  write('bible/X/John.md', '# John\n\n*Made-up translation.*\n\n## Chapter 1\n**1** In the start.\n**2** Then more.\n');
  write('essays/one.md', '# One\n\n*A writer, 1900. OCR scan.*\n\n## Part\nCites John 1:1 plainly.\n');
  write('essays/locked.md', '# Locked\n\n*Modern book; under copyright; private study copy.*\n\nShort words.\n');
  write('others/theirs.md', '# Theirs\n\n*Their book.*\n\nTheir claim.\n');
  write('drafts/wip.md', '# WIP\n\nnot indexed\n');
  write('essays/README.md', '# Readme\n\nnot indexed\n');
  write('essays/.hidden.md', 'not indexed');
  write('essays/picture.png', 'not indexed');
  const profile = normalizeProfile({
    name: 'Scribe',
    library: {
      path: lib,
      skip: ['drafts'],
      skipNames: ['README.md'],
      classes: { witness: ['others'] },
      adapters: [{ match: 'bible/X', adapter: 'scripture-book', translation: 'X' }],
      studyCopyPhrases: ['private study copy'],
      ocrPhrases: ['OCR'],
    },
  }, lib);
  const db = openCorpus(':memory:');
  t.after(() => db.close());
  return { lib, write, profile, db };
}

const row = (db, rel) => db.prepare('SELECT * FROM sources WHERE path = ?').get(rel);

test('a first run indexes what the profile allows, with classes and flags', (t) => {
  const { profile, db } = setup(t);
  const { counts, problems } = ingest(profile, { db });
  assert.deepEqual(counts, { added: 4, updated: 0, unchanged: 0, touched: 0, removed: 0, failed: 0, passages: 5 });
  assert.deepEqual(problems, []);
  assert.deepEqual(db.prepare('SELECT path FROM sources ORDER BY path').all().map(r => r.path),
    ['bible/X/John.md', 'essays/locked.md', 'essays/one.md', 'others/theirs.md']);
  const john = row(db, 'bible/X/John.md');
  assert.equal(john.adapter, 'scripture-book');
  assert.equal(john.book, 'John');
  assert.equal(john.translation, 'X');
  assert.equal(john.shelf, 'bible');
  assert.equal(row(db, 'essays/one.md').ocr, 1);
  assert.equal(row(db, 'essays/one.md').rights, 'open');
  assert.equal(row(db, 'essays/locked.md').rights, 'study');
  assert.equal(row(db, 'others/theirs.md').class, 'witness');
  assert.equal(row(db, 'essays/one.md').class, 'ours');
  const cited = db.prepare("SELECT s.path FROM passage_refs r JOIN passages p ON p.id = r.passage_id JOIN sources s ON s.id = p.source_id WHERE r.book = 'John' AND r.chapter = 1 AND r.verse = 1").all();
  assert.deepEqual(cited.map(r => r.path), ['essays/one.md']);
});

test('a second run reads only what changed and drops what left', (t) => {
  const { lib, write, profile, db } = setup(t);
  ingest(profile, { db });
  // Same bytes, new time: touched, not parsed.
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(lib, 'essays/one.md'), later, later);
  // New bytes: parsed again.
  write('others/theirs.md', '# Theirs\n\n*Their book.*\n\nA new claim.\n\nAnd another, much longer than before.\n');
  fs.rmSync(path.join(lib, 'essays/locked.md'));
  write('essays/two.md', '# Two\n\nFresh.\n');
  const { counts } = ingest(profile, { db });
  assert.deepEqual(counts, { added: 1, updated: 1, unchanged: 1, touched: 1, removed: 1, failed: 0, passages: 2 });
  assert.equal(row(db, 'essays/locked.md'), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM passages_fts WHERE passages_fts MATCH 'claim'").get().n, 1);
  const again = ingest(profile, { db }).counts;
  assert.equal(again.unchanged, 4);
});

test('a changed rule or --force reads unchanged files again', (t) => {
  const { profile, db } = setup(t);
  ingest(profile, { db });
  assert.equal(ingest(profile, { db }).counts.unchanged, 4);
  const moved = { ...profile, library: { ...profile.library, classes: { witness: ['others', 'essays/one.md'] } } };
  const c = ingest(moved, { db }).counts;
  assert.equal(c.updated, 1, 'only the file whose class changed is read again');
  assert.equal(row(db, 'essays/one.md').class, 'witness');
  assert.equal(ingest(moved, { db, force: true }).counts.updated, 4);
  assert.equal(ingest(moved, { db }).counts.unchanged, 4);
});

test('only limits both reading and removing; dry runs write nothing', (t) => {
  const { lib, profile, db } = setup(t);
  ingest(profile, { db });
  fs.rmSync(path.join(lib, 'essays/one.md'));
  fs.rmSync(path.join(lib, 'others/theirs.md'));
  const dry = ingest(profile, { db, only: ['others'], dryRun: true });
  assert.equal(dry.counts.removed, 1);
  assert.ok(row(db, 'others/theirs.md'), 'a dry run removes nothing');
  ingest(profile, { db, only: ['others'] });
  assert.equal(row(db, 'others/theirs.md'), undefined);
  assert.ok(row(db, 'essays/one.md'), 'files outside "only" stay');
});

test('only takes paths in the profile\'s form and refuses one that could never match', (t) => {
  const { lib, profile, db } = setup(t);
  ingest(profile, { db });
  fs.rmSync(path.join(lib, 'others/theirs.md'));
  assert.throws(() => ingest(profile, { db, only: [path.join(lib, 'others')] }), /only: ".*others" must be relative to library\.path/);
  assert.throws(() => ingest(profile, { db, only: ['essays/../others'] }), /only: .* must be relative/);
  assert.ok(row(db, 'others/theirs.md'), 'a refused scope removes nothing');
  assert.equal(ingest(profile, { db, only: [' ./others/ '] }).counts.removed, 1);
  assert.equal(row(db, 'others/theirs.md'), undefined);
});

test('a scope that matches no file and nothing indexed is an error, before anything is written', (t) => {
  const { write, profile, db } = setup(t);
  ingest(profile, { db });
  write('essays/new.md', '# New\n\nNot yet indexed.\n');
  assert.throws(() => ingest(profile, { db, only: ['essays', 'esays'] }), /^Error: nothing under --only esays$/);
  assert.equal(row(db, 'essays/new.md'), undefined, 'the good scope was not run either');
  assert.throws(() => ingest(profile, { db: null, only: ['bible/Y'], dryRun: true }), /nothing under --only bible\/Y/);
  // A shelf whose files all left still matches what is indexed under it.
  for (const f of ['bible/X/John.md']) fs.rmSync(path.join(profile.library.path, f));
  assert.equal(ingest(profile, { db, only: ['bible'] }).counts.removed, 1);
});

test('links are never followed, and what was indexed at or under one is kept', (t) => {
  const { lib, write, profile, db } = setup(t);
  ingest(profile, { db });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-outside-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  // A shelf moved to another drive and linked back keeps its rows, and so
  // does a file that became a link.
  fs.renameSync(path.join(lib, 'others'), path.join(out, 'others'));
  fs.symlinkSync(path.join(out, 'others'), path.join(lib, 'others'));
  fs.renameSync(path.join(lib, 'essays/locked.md'), path.join(out, 'locked.md'));
  fs.symlinkSync(path.join(out, 'locked.md'), path.join(lib, 'essays/locked.md'));
  // Links inside the library are not followed either: through one, a
  // skipped or hidden file would be judged by the link's path.
  write('essays/.secret.md', '# Secret\n\nHidden.\n');
  fs.symlinkSync('one.md', path.join(lib, 'essays/alias.md'));
  fs.symlinkSync('.secret.md', path.join(lib, 'essays/shown.md'));
  fs.symlinkSync('../drafts', path.join(lib, 'essays/wip'));
  fs.symlinkSync('..', path.join(lib, 'essays/loop'));
  fs.symlinkSync('nowhere.md', path.join(lib, 'essays/broken.md'));
  fs.symlinkSync('one.md', path.join(lib, 'drafts/skipped.md'));
  fs.symlinkSync('one.md', path.join(lib, 'essays/cover.jpg'));
  const { counts, problems } = ingest(profile, { db });
  assert.deepEqual(counts, { added: 0, updated: 0, unchanged: 2, touched: 0, removed: 0, failed: 0, passages: 0 });
  assert.equal(row(db, 'others/theirs.md').class, 'witness');
  assert.ok(row(db, 'essays/locked.md'));
  assert.deepEqual(db.prepare('SELECT path FROM sources ORDER BY path').all().map(r => r.path),
    ['bible/X/John.md', 'essays/locked.md', 'essays/one.md', 'others/theirs.md']);
  assert.deepEqual(problems.map(p => p.path).sort(),
    ['essays/alias.md', 'essays/broken.md', 'essays/locked.md', 'essays/loop', 'essays/shown.md', 'essays/wip', 'others']);
  assert.ok(problems.every(p => p.warning === 'link not followed' && p.link), 'a link to a file never indexed (cover.jpg) gets no warning');

  // A link gone, its rows go too.
  fs.rmSync(path.join(lib, 'others'));
  assert.equal(ingest(profile, { db }).counts.removed, 1);
  assert.equal(row(db, 'others/theirs.md'), undefined);
});

test('a file that cannot be stored is reported and the run goes on, removals included', (t) => {
  const { lib, write, profile, db } = setup(t);
  ingest(profile, { db });
  const before = row(db, 'essays/one.md').sha256;
  write('essays/one.md', '# One\n\nRewritten, and longer than it was.\n');
  write('more/new.md', '# New\n\nAfter the failing file.\n');
  fs.rmSync(path.join(lib, 'others/theirs.md'));
  db.exec("CREATE TEMP TRIGGER refuse_one BEFORE INSERT ON sources WHEN new.path = 'essays/one.md' BEGIN SELECT RAISE(ABORT, 'disk said no'); END");
  const { counts, problems } = ingest(profile, { db });
  assert.equal(counts.failed, 1);
  assert.equal(counts.added, 1, 'files after the failure are still read');
  assert.equal(counts.removed, 1, 'removals still happen');
  assert.ok(problems.some(p => p.path === 'essays/one.md' && /^not stored: disk said no/.test(p.warning)));
  assert.equal(row(db, 'essays/one.md').sha256, before, 'the old rows stay');
  assert.ok(row(db, 'more/new.md'));
  assert.equal(row(db, 'others/theirs.md'), undefined);
});

test('a file that vanishes or cannot be read mid-run is a failure that keeps its rows', (t) => {
  const { lib, write, profile, db } = setup(t);
  write('essays/zz.md', '# ZZ\n\nText.\n');
  ingest(profile, { db });
  let done = false;
  // Once essays/ has been listed, one file goes and another becomes a folder.
  const onFile = (rel) => {
    if (rel !== 'essays/locked.md' || done) return;
    done = true;
    fs.rmSync(path.join(lib, 'essays/one.md'));
    fs.rmSync(path.join(lib, 'essays/zz.md'));
    fs.mkdirSync(path.join(lib, 'essays/zz.md'));
  };
  const { counts, problems } = ingest(profile, { db, onFile });
  assert.ok(done);
  assert.deepEqual(counts, { added: 0, updated: 0, unchanged: 3, touched: 0, removed: 0, failed: 2, passages: 0 });
  assert.ok(row(db, 'essays/one.md'), 'a file that went missing may have gone with its drive');
  assert.ok(row(db, 'essays/zz.md'), 'one that could not be read keeps its old rows');
  assert.ok(problems.some(p => p.path === 'essays/one.md' && /^not read: .*ENOENT/.test(p.warning)));
  assert.ok(problems.some(p => p.path === 'essays/zz.md' && /^not read: .*EISDIR/.test(p.warning)));
  // Seen as gone on the next run, both leave.
  assert.equal(ingest(profile, { db }).counts.removed, 2);
  assert.equal(row(db, 'essays/one.md'), undefined);
});

test('a library that goes during the run removes nothing, and says so', (t) => {
  const { lib, profile, db } = setup(t);
  ingest(profile, { db });
  fs.rmSync(path.join(lib, 'others/theirs.md'));
  const away = `${lib}-away`;
  t.after(() => fs.rmSync(away, { recursive: true, force: true }));
  // After the first file the drive is pulled out, or a file takes its place.
  for (const replace of [() => {}, () => fs.writeFileSync(lib, 'not a folder')]) {
    let done = false;
    const onFile = () => {
      if (done) return;
      done = true;
      fs.renameSync(lib, away);
      replace();
    };
    const { counts, problems } = ingest(profile, { db, onFile });
    fs.rmSync(lib, { force: true });
    fs.renameSync(away, lib);
    assert.ok(done);
    assert.equal(counts.removed, 0);
    assert.equal(counts.failed, 2, 'the files after it could not be read');
    assert.ok(row(db, 'others/theirs.md'), 'a file deleted before the run is kept too');
    assert.deepEqual(problems.at(-1), { path: lib, warning: 'the library folder went missing during the run; nothing was removed' });
  }
  assert.equal(ingest(profile, { db }).counts.removed, 1, 'back again, the run removes what left');
});

test('a missing or empty library never empties the index', (t) => {
  const { lib, profile, db } = setup(t);
  ingest(profile, { db });
  const before = stats(db).sources;
  const gone = { ...profile, library: { ...profile.library, path: path.join(lib, 'not-mounted') } };
  assert.throws(() => ingest(gone, { db }), /library folder .* is missing/);
  for (const d of ['bible', 'essays', 'others']) fs.rmSync(path.join(lib, d), { recursive: true });
  assert.throws(() => ingest(profile, { db }), /no files found .* nothing was removed/);
  assert.equal(stats(db).sources, before);
});

test('rights: study phrases in the source line or first pages, open phrases, then the default', (t) => {
  const { write, profile, db } = setup(t);
  write('more/pd.md', '# PD\n\n*Old book, public domain.*\n\nText.\n');
  write('more/body.md', '# Body\n\n*Old book, public domain.*\n\nCopyright 2001. All rights reserved.\n\nText.\n');
  write('more/silent.md', '# Silent\n\n*No word on rights.*\n\nText.\n');
  write('more/banner.md', '# Banner\n\n*Plain line.*\n\n[OCR-UNVERIFIED]\n\nText.\n');
  const strict = { ...profile, library: { ...profile.library, studyBodyPhrases: ['All rights reserved'], openPhrases: ['public domain'], defaultRights: 'study', ocrMarkers: ['[OCR-UNVERIFIED]'] } };
  ingest(strict, { db, only: ['more', 'essays'] });
  assert.equal(row(db, 'more/pd.md').rights, 'open');
  assert.equal(row(db, 'more/body.md').rights, 'study', 'a notice in the body outweighs an open source line');
  assert.equal(row(db, 'more/silent.md').rights, 'study', 'no word on rights falls to the default');
  assert.equal(row(db, 'essays/locked.md').rights, 'study');
  assert.equal(row(db, 'more/banner.md').ocr, 1);
  assert.equal(row(db, 'more/pd.md').ocr, 0);
});

test('a file a parser cannot read is reported and the run goes on', (t) => {
  const { write, profile, db } = setup(t);
  write('bible/X/Mystery_Scroll.md', '# Mystery\n\n## Chapter 1\n**1** x\n');
  const bad = { ...profile, library: { ...profile.library, adapters: [...profile.library.adapters, { match: 'others', adapter: 'nonesuch' }] } };
  const { counts, problems } = ingest(bad, { db });
  assert.equal(counts.failed, 1);
  assert.ok(problems.some(p => p.path === 'others/theirs.md' && /unknown adapter "nonesuch"/.test(p.warning)));
  assert.ok(problems.some(p => p.path === 'bible/X/Mystery_Scroll.md' && /no book matches/.test(p.warning)));
  assert.ok(row(db, 'essays/one.md'));
});

test('the command line ingests, reports and refuses a missing profile', (t) => {
  const { execFileSync, spawnSync } = require('node:child_process');
  const { lib } = setup(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(__dirname, '..', 'scripts', 'resident-bot-corpus.js');
  const missing = spawnSync(process.execPath, [cli, 'stats', '--profile', dir], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no profile.json/);
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name: 'Scribe', library: { path: lib, skip: ['drafts'], skipNames: ['README.md'] } }));
  const out = execFileSync(process.execPath, [cli, 'ingest', '--profile', dir], { encoding: 'utf8' });
  assert.match(out, /^4 added, 0 updated/m);
  assert.ok(fs.existsSync(path.join(dir, 'corpus.db')), 'the index sits beside the profile by default');
  assert.match(execFileSync(process.execPath, [cli, 'stats', '--profile', dir], { encoding: 'utf8' }), /^4 sources, \d+ passages/m);
});

test('the command line refuses unknown options, takes --only in every form, and dry-runs against the index', (t) => {
  const { execFileSync, spawnSync } = require('node:child_process');
  const { lib, write } = setup(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(__dirname, '..', 'scripts', 'resident-bot-corpus.js');
  const run = (...args) => execFileSync(process.execPath, [cli, ...args, '--profile', dir], { encoding: 'utf8' });
  const corpus = path.join(dir, 'corpus.db');
  fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ name: 'Scribe', library: { path: lib, skip: ['drafts'], skipNames: ['README.md'] } }));

  const typo = spawnSync(process.execPath, [cli, 'ingest', '--dryrun', '--profile', dir], { encoding: 'utf8' });
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /unknown option --dryrun for ingest/);
  assert.equal(spawnSync(process.execPath, [cli, 'stats', '--force', '--profile', dir], { encoding: 'utf8' }).status, 1);
  assert.equal(spawnSync(process.execPath, [cli, 'ingest', '--dry-run=yes', '--profile', dir], { encoding: 'utf8' }).status, 1);
  assert.equal(fs.existsSync(corpus), false, 'a refused command writes nothing');

  assert.match(run('ingest', '--dry-run'), /^Dry run: 4 added, 0 updated, 0 touched, 0 unchanged, 0 removed/m);
  assert.equal(fs.existsSync(corpus), false, 'a dry run with no index creates none');
  // An empty file (a first build that failed) is no index either.
  fs.writeFileSync(corpus, '');
  assert.match(run('ingest', '--dry-run'), /^Dry run: 4 added/m);
  assert.equal(fs.statSync(corpus).size, 0);
  assert.match(run('ingest'), /^4 added/m);

  fs.rmSync(path.join(lib, 'essays/locked.md'));
  write('others/theirs.md', '# Theirs\n\n*Their book.*\n\nA new claim, longer than the old one.\n');
  assert.match(run('ingest', '--dry-run'), /^Dry run: 0 added, 1 updated, 0 touched, 2 unchanged, 1 removed/m);
  assert.match(run('stats'), /^4 sources/m, 'the dry run wrote nothing');

  assert.match(run('ingest', '--only=others'), /^0 added, 1 updated, 0 touched, 0 unchanged, 0 removed/m);
  assert.match(run('ingest', '--only', 'bible', '--only', ' essays ', '--only=others'), /^0 added, 0 updated, 0 touched, 3 unchanged, 1 removed/m);

  // A value is one path, commas and all, and one that matches nothing stops the run.
  write('authors/Doe, Jane/x.md', '# X\n\nText.\n');
  write('Jane/y.md', '# Y\n\nText.\n');
  assert.match(run('ingest', '--only', 'authors/Doe, Jane'), /^1 added, 0 updated, 0 touched, 0 unchanged, 0 removed/m);
  const nothing = spawnSync(process.execPath, [cli, 'ingest', '--only', 'bb', '--profile', dir], { encoding: 'utf8' });
  assert.equal(nothing.status, 1);
  assert.match(nothing.stderr, /^resident-bot-corpus: nothing under --only bb$/m);
});
