'use strict';

// The resident bot's private profile (src/residentBot/profile.js): what a
// valid profile needs, and how its library rules pick skipped files, a
// source's class and its adapter by the longest matching path.
//
//   node --test test/residentBotProfile.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeProfile, loadProfile, isSkipped, classOf, adapterFor } = require('../src/residentBot/profile');

const LIB = path.join(os.tmpdir(), 'resident-bot-library');
const base = (library = {}) => ({ name: 'Scribe', library: { path: LIB, ...library } });

test('a profile needs a usable name and an absolute library path', () => {
  assert.throws(() => normalizeProfile({ ...base(), name: 'no spaces allowed' }, '/x'), /name must be/);
  assert.throws(() => normalizeProfile({ name: 'Scribe', library: { path: 'relative/lib' } }, '/x'), /absolute path/);
  assert.throws(() => normalizeProfile(base({ classes: { enemy: ['x'] } }), '/x'), /unknown class "enemy"/);
  assert.throws(() => normalizeProfile(base({ adapters: [{ match: 'a' }] }), '/x'), /needs "match" and "adapter"/);
  assert.throws(() => normalizeProfile(base({ skip: [''] }), '/x'), /non-empty strings/);
  assert.throws(() => normalizeProfile(base({ defaultRights: 'free' }), '/x'), /defaultRights/);
  const p = normalizeProfile(base(), '/data/resident-bot');
  assert.equal(p.corpusPath, path.join('/data/resident-bot', 'corpus.db'));
  assert.equal(p.shelfPath, path.join('/data/resident-bot', 'shelf.db'));
  assert.equal(p.library.defaultClass, 'ours');
});

test('a library path that is absolute or climbs with ".." is refused, not ignored', () => {
  assert.throws(() => normalizeProfile(base({ skip: [path.join(LIB, 'drafts')] }), '/x'), /library\.skip: ".*drafts" must be relative to library\.path/);
  assert.throws(() => normalizeProfile(base({ skip: ['/drafts'] }), '/x'), /library\.skip/);
  assert.throws(() => normalizeProfile(base({ classes: { witness: ['./essays/../others'] } }), '/x'), /library\.classes\.witness: ".\/essays\/..\/others" must be relative/);
  assert.throws(() => normalizeProfile(base({ adapters: [{ match: '../elsewhere', adapter: 'prose' }] }), '/x'), /library\.adapters\[0\]\.match/);
  assert.throws(() => normalizeProfile(base({ adapters: [{ match: 'a\\..\\b', adapter: 'prose' }] }), '/x'), /library\.adapters\[0\]\.match/);
  assert.throws(() => normalizeProfile(base({ skipNames: ['notes/README.md'] }), '/x'), /library\.skipNames: "notes\/README\.md" must be a file or folder name/);
  assert.throws(() => normalizeProfile(base({ skipNames: ['..'] }), '/x'), /library\.skipNames/);
  const p = normalizeProfile(base({ skip: ['./a/', 'b\\c', 'names..with..dots'], classes: { witness: ['..x'] } }), '/x');
  assert.deepEqual(p.library.skip, ['a', 'b/c', 'names..with..dots']);
  assert.deepEqual(p.library.classes.witness, ['..x'], 'only a whole ".." part climbs');
});

test('a library path with a "." or empty part or a leading "~/", or an empty skip, is refused', () => {
  const lists = {
    'library.skip': p => base({ skip: [p] }),
    'library.classes.witness': p => base({ classes: { witness: [p] } }),
    'library.adapters[0].match': p => base({ adapters: [{ match: p, adapter: 'prose' }] }),
  };
  for (const [what, profile] of Object.entries(lists)) {
    const label = what.replace(/[.[\]]/g, '\\$&');
    for (const p of ['a/./b', 'a//b', '.', 'a/.']) {
      assert.throws(() => normalizeProfile(profile(p), '/x'), new RegExp(`^Error: ${label}: ".*" has a "\\." or empty part`), `${what} ${p}`);
    }
    for (const p of ['~/lib/x', '~', './~/x']) {
      assert.throws(() => normalizeProfile(profile(p), '/x'), new RegExp(`^Error: ${label}: ".*" starts with "~/"`), `${what} ${p}`);
    }
    assert.doesNotThrow(() => normalizeProfile(profile('~archive/old'), '/x'), 'a folder may be named with a "~"');
  }
  assert.deepEqual(normalizeProfile(base({ skipNames: ['~lock.md'] }), '/x').library.skipNames, ['~lock.md']);
  assert.throws(() => normalizeProfile(base({ skip: ['./'] }), '/x'), /library\.skip: an empty path .* would skip the whole library/);
  // "" stays a catch-all for classes and adapters.
  const p = normalizeProfile(base({ classes: { witness: ['./'] }, adapters: [{ match: '', adapter: 'transcript' }] }), '/x');
  assert.equal(classOf(p, 'any/x.md'), 'witness');
  assert.equal(adapterFor(p, 'any/x.md').adapter, 'transcript');
});

test('a rule\'s own class, rights and sizes are checked like the library\'s', () => {
  const rule = extra => base({ adapters: [{ match: 'a', adapter: 'prose', ...extra }] });
  assert.throws(() => normalizeProfile(rule({ class: 'Playbook' }), '/x'), /library\.adapters\[0\]\.class: unknown class "Playbook"/);
  assert.throws(() => normalizeProfile(rule({ rights: 'Study' }), '/x'), /library\.adapters\[0\]\.rights must be "open" or "study"/);
  for (const maxChars of [0, -5, 1.5, '2400', false]) {
    assert.throws(() => normalizeProfile(rule({ maxChars }), '/x'), /library\.adapters\[0\]\.maxChars must be a whole number above 0/, String(maxChars));
  }
  for (const minChars of [-1, 2.5, '60']) {
    assert.throws(() => normalizeProfile(rule({ minChars }), '/x'), /library\.adapters\[0\]\.minChars/, String(minChars));
  }
  normalizeProfile(rule({ class: null, rights: null, maxChars: null }), '/x');
  const p = normalizeProfile(rule({ class: 'playbook', rights: 'study', maxChars: 800, minChars: 0 }), '/x');
  assert.equal(adapterFor(p, 'a/x.md').class, 'playbook');
  assert.equal(adapterFor(p, 'a/x.md').minChars, 0);
});

test('the corpus and the shelf cannot share a file', () => {
  assert.throws(() => normalizeProfile({ ...base(), corpusPath: 'bot.db', shelfPath: './bot.db' }, '/data/resident-bot'), /corpusPath and shelfPath must be different files/);
  assert.throws(() => normalizeProfile({ ...base(), corpusPath: 'shelf.db' }, '/data/resident-bot'), /different files/);
});

test('library rules match by the longest path, folders and files alike', () => {
  const p = normalizeProfile(base({
    skip: ['drafts', './notes/', 'playbook/voice.md'],
    skipNames: ['README.md'],
    classes: { witness: ['others', 'philosophy/Critics'], playbook: ['playbook'] },
    adapters: [
      { match: 'bible', adapter: 'prose' },
      { match: 'bible/KJV/', adapter: 'scripture-book', translation: 'KJV' },
    ],
  }), '/x');
  assert.equal(isSkipped(p, 'drafts/a.md'), true);
  assert.equal(isSkipped(p, 'notes'), true);
  assert.equal(isSkipped(p, 'playbook/voice.md'), true);
  assert.equal(isSkipped(p, 'playbook/topics.md'), false);
  assert.equal(isSkipped(p, 'draftsman/a.md'), false, 'a prefix of a name is not its folder');
  assert.equal(isSkipped(p, 'deep/shelf/README.md'), true, 'skipNames apply at any depth');
  assert.equal(isSkipped(p, 'deep/README.md.bak'), false);
  assert.equal(classOf(p, 'others/sect/book.md'), 'witness');
  assert.equal(classOf(p, 'philosophy/Critics/x.md'), 'witness');
  assert.equal(classOf(p, 'philosophy/Ancient/x.md'), 'ours');
  assert.equal(classOf(p, 'playbook/topics.md'), 'playbook');
  assert.equal(adapterFor(p, 'bible/KJV/John.md').translation, 'KJV');
  assert.equal(adapterFor(p, 'bible/Other/x.md').adapter, 'prose');
  assert.equal(adapterFor(p, 'misc/x.md').adapter, 'prose', 'prose is the default');
});

test('library-wide dropLines come before each rule\'s own, the default rule included', () => {
  const p = normalizeProfile(base({
    dropLines: ['^Watermark'],
    adapters: [{ match: 'a', adapter: 'prose', dropLines: ['^Own'] }, { match: 'b', adapter: 'prose' }],
  }), '/x');
  assert.deepEqual(adapterFor(p, 'a/x.md').dropLines, ['^Watermark', '^Own']);
  assert.deepEqual(adapterFor(p, 'b/x.md').dropLines, ['^Watermark']);
  assert.deepEqual(adapterFor(p, 'c/x.md').dropLines, ['^Watermark']);
  assert.equal(adapterFor(normalizeProfile(base(), '/x'), 'c/x.md').dropLines, undefined);
});

test('paths may use * within a name and ** across folders', () => {
  const p = normalizeProfile(base({
    skip: ['*/tmp', 'a/*.bak.md'],
    classes: { reference: ['tools'], witness: ['others/**/Transcripts'] },
    adapters: [{ match: 'others/**/Transcripts', adapter: 'transcript' }],
  }), '/x');
  assert.equal(isSkipped(p, 'shelf/tmp/x.md'), true);
  assert.equal(isSkipped(p, 'shelf/deeper/tmp/x.md'), false, '* does not cross folders');
  assert.equal(isSkipped(p, 'a/old.bak.md'), true);
  assert.equal(isSkipped(p, 'a/old.md'), false);
  assert.equal(adapterFor(p, 'others/x/y/Transcripts/v.md').adapter, 'transcript');
  assert.equal(adapterFor(p, 'others/Transcripts/v.md').adapter, 'transcript', '** may match no folders');
  assert.equal(adapterFor(p, 'others/x/NotTranscripts/v.md').adapter, 'prose');
  assert.equal(classOf(p, 'others/x/Transcripts/v.md'), 'witness');
  assert.equal(classOf(p, 'tools/lexicon.md'), 'reference');
});

test('loadProfile reads profile.json from its folder, or gives null when there is none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-bot-profile-'));
  try {
    assert.equal(loadProfile(dir), null);
    fs.writeFileSync(path.join(dir, 'profile.json'), '{ not json');
    assert.throws(() => loadProfile(dir), /not valid JSON/);
    fs.writeFileSync(path.join(dir, 'profile.json'), JSON.stringify({ ...base(), corpusPath: 'index/c.db' }));
    const p = loadProfile(dir);
    assert.equal(p.name, 'Scribe');
    assert.equal(p.corpusPath, path.join(dir, 'index', 'c.db'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
