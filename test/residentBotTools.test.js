'use strict';

// The resident bot's library lookups as model tools
// (src/residentBot/tools.js): strict definitions, what each lookup returns,
// the playbook and guard sections kept out, the caps on what comes back,
// gaps for lookups that find nothing, and the passages remembered for the
// quote check. Built from made-up texts through the real parsers.
//
//   node --test test/residentBotTools.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const { openCorpus, replaceSource } = require('../src/residentBot/corpus/store');
const { ADAPTERS } = require('../src/residentBot/corpus/adapters');
const { createTools } = require('../src/residentBot/tools');

let n = 0;
function add(db, rel, adapter, text, extra = {}, rule = {}) {
  const res = ADAPTERS[adapter](text, { rel, rule: { match: '', ...rule } });
  replaceSource(db, {
    path: rel, shelf: rel.split('/')[0], title: res.header.title, source_line: res.header.sourceLine,
    class: 'ours', rights: 'open', adapter, translation: res.translation || null, book: res.book || null,
    bytes: 1, mtime_ms: 1, sha256: `h${++n}`, ...extra,
  }, res.passages);
}

const psalm119 = (label) => `# Psalms\n\n## Chapter 119\n${Array.from({ length: 176 }, (_, i) => `**${i + 1}** Line ${i + 1} of the long psalm, ${label}.`).join('\n')}\n`;

function build() {
  const db = openCorpus(':memory:');
  add(db, 'bible/A/John.md', 'scripture-book', '# John\n\n## Chapter 14\n**27** Peace I leave.\n**28** Greater than I.\n**29** Before it happens.\n', {}, { translation: 'A' });
  add(db, 'bible/B/John.md', 'scripture-book', '# John\n\n## Chapter 14\n**28** The other wording of greater.\n', { class: 'witness', rights: 'study', ocr: 1 }, { translation: 'B' });
  add(db, 'bible/A/Psalms.md', 'scripture-book', psalm119('A'), {}, { translation: 'A' });
  add(db, 'bible/B/Psalms.md', 'scripture-book', psalm119('B'), { class: 'witness', rights: 'study' }, { translation: 'B' });
  add(db, 'bible/G/Psalms.md', 'scripture-book', '# Psalms\n\n## Chapter 22\n**1** The shepherd line, Greek numbering.\n', { versification: 'lxx' }, { translation: 'G' });
  add(db, 'play/P/John.md', 'scripture-book', '# John\n\n## Chapter 14\n**28** A playbook wording.\n', { class: 'playbook' }, { translation: 'P' });
  // A playbook copy that shares a citable translation's name.
  add(db, 'play/A/John.md', 'scripture-book', '# John\n\n## Chapter 14\n**28** A playbook copy of A.\n', { class: 'playbook' }, { translation: 'A' });
  add(db, 'notes/John.md', 'verse-commentary', [
    '# John: notes', '', '## Chapter 14', '',
    '### 14:28', '', '**Early Writer** (200) · *Early Work, 2.28.8*', '', 'An early note on the Father being greater.',
  ].join('\n'));
  add(db, 'essays/cites.md', 'prose', '# On the Saying\n\nThe saying in John 14:28 is about the Father as source.\n');
  add(db, 'essays/long.md', 'prose', `# Long Essay\n\nThe opening words on shepherds. ${'Filler about the sheepfold. '.repeat(120)}\n`, { rights: 'study' });
  add(db, 'essays/parts.md', 'sectioned', '# Parts\n\n## One\nFirst part.\n## Two\nSecond part.\n## Weak spots\nAvoid this line.\n## Four\nFourth part.\n## Five\nFifth part.\n## Six\nSixth part.\n',
    {}, { sectionKinds: { 'weak spots': 'guard' } });
  add(db, 'others/claim.md', 'prose', '# Their Claim\n\nThey say the shepherd was only a man.\n', { class: 'witness', ocr: 1 });
  add(db, 'play/guide.md', 'sectioned', '# Guide\n\n## Frame\nAnswer the shepherd claim with John 14:28.\n', { class: 'playbook' });
  for (let i = 0; i < 55; i++) add(db, `many/source${String(i).padStart(2, '0')}.md`, 'prose', `# Source ${i}\n\nA short text.\n`);
  return db;
}

const call = async (tools, name, input) => JSON.parse(await tools.execute(name, input));
const idOf = (db, heading) => db.prepare('SELECT id FROM passages WHERE heading = ?').get(heading).id;

test('definitions are strict, closed objects, and the translations are the citable ones', () => {
  const t = createTools(build());
  assert.deepEqual(t.definitions.map(d => d.name), ['search_library', 'lookup_verse', 'commentary_on', 'read_passage', 'list_sources']);
  for (const d of t.definitions) {
    assert.equal(d.strict, true);
    assert.equal(d.input_schema.additionalProperties, false);
    for (const r of d.input_schema.required) assert.ok(r in d.input_schema.properties);
  }
  assert.deepEqual(t.definitions[1].input_schema.properties.translations.items.enum, ['A', 'B', 'G']);
  assert.equal(JSON.stringify(createTools(build()).definitions), JSON.stringify(t.definitions), 'the same every time, so the cache holds');
  assert.deepEqual(createTools(openCorpus(':memory:')).definitions[1].input_schema.properties.translations.items, { type: 'string' }, 'no empty enum');
});

test('search returns citable passages, never the playbook, and falls back to any word', async () => {
  const t = createTools(build());
  let r = await call(t, 'search_library', { query: 'shepherd' });
  assert.equal(r.matched, 'all');
  assert.deepEqual(r.results.map(x => x.source).sort(), ['Long Essay', 'Psalms', 'Their Claim']);
  const theirs = r.results.find(x => x.source === 'Their Claim');
  assert.match(theirs.use, /other side/);
  assert.match(theirs.scan, /scanned/);
  const long = r.results.find(x => x.source === 'Long Essay');
  assert.equal(long.cut, true);
  assert.equal(long.text.length, 2001);
  assert.equal(long.quoting, 'brief quotations only');
  r = await call(t, 'search_library', { query: 'shepherd zebra' });
  assert.equal(r.matched, 'any');
  r = await call(t, 'search_library', { query: 'shepherd', classes: ['witness'] });
  assert.deepEqual(r.results.map(x => x.source), ['Their Claim']);
  r = await call(t, 'search_library', { query: 'shepherd', shelf: 'others' });
  assert.deepEqual(r.results.map(x => x.source), ['Their Claim']);
  r = await call(t, 'search_library', { query: '"avoid this line"' });
  assert.deepEqual(r.results, [], 'guard sections stay out of search');
});

test('a verse in each citable translation, labelled for use and quoting', async () => {
  const t = createTools(build());
  let r = await call(t, 'lookup_verse', { reference: 'John 14:28' });
  assert.deepEqual(r.translations.map(x => [x.translation, x.verses[0].text]), [['A', 'Greater than I.'], ['B', 'The other wording of greater.']]);
  assert.equal(r.translations[0].verses[0].cite, 'John 14:28 (A)');
  assert.match(r.translations[0].use, /our side/);
  assert.match(r.translations[1].use, /other side/);
  assert.equal(r.translations[1].quoting, 'brief quotations only');
  assert.match(r.translations[1].scan, /scanned/);
  r = await call(t, 'lookup_verse', { reference: 'Jn 14:27-29', translations: ['A', 'P', 'Z'] });
  assert.deepEqual(r.translations.map(x => [x.translation, x.verses.length]), [['A', 3]], 'the playbook translation is not offered');
  await assert.rejects(t.execute('lookup_verse', { reference: 'the shepherd' }), /not a Bible reference/);
});

test('a psalm in the other numbering is marked, and a long passage stops at 150 verses', async () => {
  const t = createTools(build());
  let r = await call(t, 'lookup_verse', { reference: 'Ps 23:1' });
  assert.deepEqual(r.translations.map(x => [x.translation, x.approx]), [['G', true]]);
  r = await call(t, 'lookup_verse', { reference: 'Ps 119' });
  assert.deepEqual(r.translations.map(x => [x.translation, x.verses.length]), [['A', 150]]);
  assert.match(r.note, /Cut at 150 of 352 verses/);
});

test('writers on a verse, without the playbook', async () => {
  const t = createTools(build());
  const r = await call(t, 'commentary_on', { reference: 'John 14:28' });
  assert.deepEqual(r.excerpts.map(x => x.cite), ['Early Writer, Early Work, 2.28.8 (200), on John 14:28']);
  assert.deepEqual(r.citedBy.map(x => x.source), ['On the Saying']);
});

test('reading a passage gives the whole text and up to 3 neighbours each side, but no guard or playbook passage', async () => {
  const db = build();
  const t = createTools(db);
  const hit = (await call(t, 'search_library', { query: 'opening words' })).results[0];
  let r = await call(t, 'read_passage', { id: hit.id });
  assert.equal(r.passage.cut, undefined);
  assert.ok(r.passage.text.length > 2000);
  r = await call(t, 'read_passage', { id: idOf(db, 'One'), context: 9 });
  assert.deepEqual(r.before, []);
  assert.deepEqual(r.after.map(p => p.text), ['Second part.', 'Fourth part.'], 'three neighbours, less the guard');
  await assert.rejects(t.execute('read_passage', { id: idOf(db, 'Weak spots') }), /no passage/);
  await assert.rejects(t.execute('read_passage', { id: idOf(db, 'Frame') }), /no passage/);
  await assert.rejects(t.execute('read_passage', { id: 99999 }), /no passage/);
  await assert.rejects(t.execute('drop_tables', {}), /no tool/);
});

test('sources list leaves out the playbook and says when it is cut', async () => {
  const t = createTools(build());
  let r = await call(t, 'list_sources', { shelf: 'bible' });
  assert.deepEqual(r.sources.map(s => s.path), ['bible/A/John.md', 'bible/A/Psalms.md', 'bible/B/John.md', 'bible/B/Psalms.md', 'bible/G/Psalms.md']);
  assert.equal(r.note, undefined);
  assert.deepEqual((await call(t, 'list_sources', { query: 'claim' })).sources.map(s => [s.title, s.scan]), [['Their Claim', true]]);
  r = await call(t, 'list_sources', { shelf: 'many' });
  assert.equal(r.sources.length, 50);
  assert.match(r.note, /Showing 50 of 55 sources/);
  assert.equal((await call(t, 'list_sources', { shelf: 'play' })).sources.length, 0);
});

test('lookups that find nothing are reported as gaps, and every passage shown is kept', async () => {
  const gaps = [];
  const t = createTools(build(), { onGap: g => gaps.push(g) });
  assert.deepEqual(t.shown(), []);
  const r = await call(t, 'search_library', { query: 'zebra' });
  assert.deepEqual(r.results, []);
  await call(t, 'commentary_on', { reference: 'Gen 1:1' });
  await call(t, 'lookup_verse', { reference: 'Gen 1:1' });
  assert.deepEqual(gaps.map(g => [g.kind, g.query, g.detail.tool]), [['thin', 'zebra', 'search_library'], ['thin', 'Gen 1:1', 'commentary_on'], ['thin', 'Gen 1:1', 'lookup_verse']]);
  await call(t, 'lookup_verse', { reference: 'John 14:28', translations: ['A'] });
  await call(t, 'search_library', { query: 'opening words' });
  const shown = t.shown();
  assert.equal(shown.length, 2);
  assert.ok(shown.every(p => Number.isInteger(p.id) && Number.isInteger(p.sourceId) && Number.isInteger(p.ord) && typeof p.text === 'string'));
  assert.ok(shown.some(p => p.text.length > 2000), 'the whole text, not the cut one');
});
