'use strict';

// The library lookups the resident bot's model may make while it writes a
// reply: the tool definitions sent with each request and the function that
// answers them (runTurn's execute). They only read the corpus index.
//
// Each passage comes back with what citing it needs: its citation, how the
// bot may use its source (its class) and how much of it may be quoted (its
// rights). Shelves of class "playbook" are working notes on how to argue,
// never cited, so no lookup returns them, and neither do sections marked as
// guards (lines of argument to avoid).
//
// Every passage shown to the model is remembered, so the quote check can
// test the reply's quotations against the text the model actually read.
// Lookups that find nothing are reported through onGap, for the list of
// sources the library is missing.
//
// Given a library search index (corpus/librarySearch.js) and the profile,
// search_library searches that index by meaning and by words instead of the
// corpus index's full text, and read_passage reads its passages, whose ids
// start with "c". The index lists files the corpus walker would refuse, so
// every index passage is checked as ingest checks a file: the profile's skip
// rules, no hidden file or folder and no symbolic link on the way. Its class
// and rights follow ingest too (the corpus index's row where it has one, else
// the file's own header), and an excerpt filed under a verse takes its own
// class and rights from its writer and tags, as the verse-commentary reader
// gives them.

const fs = require('fs');
const nodePath = require('path');
const R = require('./corpus/retrieve');
const { parseReferences } = require('./corpus/refs');
const { isSkipped, classOf, adapterFor } = require('./profile');
const { readHeader, splitTags, lines } = require('./corpus/adapters');
const { rightsOf, isOcr } = require('./corpus/ingest');

const CITABLE = ['ours', 'witness', 'reference'];
const USE = {
  ours: 'our side: quote and cite as support',
  witness: 'the other side: quote only as their words, never as support',
  reference: 'scholarship or a reference work: cite for facts, not authority',
};
const QUOTING = { open: 'free to quote', study: 'brief quotations only' };
// Characters of passage text in a list of results; read_passage gives it all.
const LIST_TEXT = 2000;
// Verses lookup_verse returns at most, over all translations.
const MAX_VERSES = 150;

function definitions(translations, { hybrid = false } = {}) {
  const classes = { type: 'array', items: { type: 'string', enum: CITABLE }, description: `Only these kinds of source: ${CITABLE.map(c => `"${c}" (${USE[c]})`).join('; ')}. Leave out for all.` };
  const strict = (name, description, properties, required) => ({
    name, description, strict: true,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  });
  return [
    hybrid
      ? strict('search_library',
        'Search the library by meaning and by words at once. Returns up to 10 passages, best first, each with its id, citation, source file and lines, how it may be used and quoted, and its text (long passages are cut; read_passage gives the whole). Ask in your own words or with the words you expect the source to use; names, Greek terms and exact phrases are found by their words. Try two or three phrasings for anything a reply will rest on: a miss does not prove the library is silent.',
        {
          query: { type: 'string', description: 'A question, a paraphrase or the words to look for.' },
          classes,
          shelf: { type: 'string', description: 'Only sources on this shelf (a top-level folder name, as list_sources shows).' },
        }, ['query'])
      : strict('search_library',
        'Full-text search of the library. Returns up to 10 passages, best first, each with its id, citation, source, how it may be used and quoted, and its text (long passages are cut; read_passage gives the whole). Words must all appear unless match is "any"; a part in double quotes is searched as a phrase. When nothing matches every word, the search is repeated with any word.',
        {
          query: { type: 'string', description: 'Words or "quoted phrases" to look for.' },
          match: { type: 'string', enum: ['all', 'any'], description: 'Whether passages must hold every word (default) or any of them.' },
          classes,
          shelf: { type: 'string', description: 'Only sources on this shelf (a top-level folder name, as list_sources shows).' },
        }, ['query']),
    strict('lookup_verse',
      `A Bible verse or passage in every translation the library holds, or only some of them: ${translations.join(', ')}. At most ${MAX_VERSES} verses in all, so ask for a short range or name translations for a long one.`,
      {
        reference: { type: 'string', description: 'One reference, such as "John 3:16", "Rom 8:28-30" or "Ps 23".' },
        translations: { type: 'array', items: translations.length ? { type: 'string', enum: translations } : { type: 'string' }, description: 'Only these translations. Leave out for all.' },
      }, ['reference']),
    strict('commentary_on',
      'What writers in the library said on a verse: excerpts filed under it (the closest first, then by date), and essays and notes that cite it.',
      {
        reference: { type: 'string', description: 'One reference, such as "John 14:28".' },
        classes,
      }, ['reference']),
    strict('read_passage',
      'One passage in full by its id, with up to 3 passages either side of it in the same source for context.',
      {
        id: { type: 'string', description: 'The passage id from another lookup, as it gave it (such as "1234" or "c1234").' },
        context: { type: 'integer', description: 'Passages to add on each side, 0 to 3 (default 0).' },
      }, ['id']),
    strict('list_sources',
      'Sources in the library, up to 50 (with a note when more match): their path, title, shelf, how they may be used and quoted. Filter by shelf, by words in the title, or both.',
      {
        shelf: { type: 'string', description: 'A top-level folder name, such as "patristic".' },
        query: { type: 'string', description: 'Words that must appear in the title or source line.' },
      }, []),
  ];
}

function createTools(db, { onGap = () => {}, library = null, profile = null } = {}) {
  if (library && !profile) throw new Error('createTools: a library index needs the profile');
  const translations = db.prepare(`SELECT DISTINCT translation FROM sources WHERE adapter = 'scripture-book' AND translation IS NOT NULL
    AND class IN (${CITABLE.map(() => '?').join(', ')}) ORDER BY translation`).all(...CITABLE).map(r => r.translation);
  const seen = new Set();
  // Library index chunks shown, by id.
  const seenChunks = new Map();

  // A passage as the model sees it, remembered for the quote check.
  function view(p, maxText = Infinity) {
    seen.add(p.id);
    const cut = p.text.length > maxText;
    const out = {
      id: String(p.id),
      cite: p.citation,
      source: p.source.title,
      use: USE[p.class] || USE.ours,
      quoting: QUOTING[p.rights] || QUOTING.study,
    };
    if (p.source.ocr) out.scan = 'scanned text: check the wording with read_passage before quoting';
    if (p.approx) out.approx = true;
    out.text = cut ? `${p.text.slice(0, maxText)}…` : p.text;
    if (cut) out.cut = true;
    return out;
  }

  // A library file as ingest would judge it: { class, rights, ocr, rule },
  // or null when ingest would not read it.
  const sourceRow = db.prepare('SELECT class, rights, ocr FROM sources WHERE path = ?');
  const fileInfo = new Map();
  const HEAD_BYTES = 256 * 1024;
  function fileOf(rel) {
    if (fileInfo.has(rel)) return fileInfo.get(rel);
    let info = null;
    const root = profile.library.path;
    const abs = nodePath.join(root, rel);
    const parts = rel.split('/');
    if (!isSkipped(profile, rel) && !parts.some(p => p.startsWith('.') || p === '') && !nodePath.isAbsolute(rel) && !parts.includes('..')) {
      try {
        // No link anywhere below the library root.
        let at = root;
        let linked = false;
        for (const p of parts) { at = nodePath.join(at, p); if (fs.lstatSync(at).isSymbolicLink()) { linked = true; break; } }
        if (!linked) {
          const rule = adapterFor(profile, rel);
          const row = sourceRow.get(rel);
          if (row) {
            info = { class: row.class, rights: row.rights, ocr: !!row.ocr, rule };
          } else {
            const fd = fs.openSync(abs, 'r');
            const buf = Buffer.alloc(HEAD_BYTES);
            const got = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
            fs.closeSync(fd);
            const text = buf.subarray(0, got).toString('utf8');
            const header = readHeader(lines(text));
            info = { class: rule.class || classOf(profile, rel), rights: rightsOf(profile, rule, header, text), ocr: isOcr(profile, rule, header, text), rule };
          }
        }
      } catch {
        info = null;
      }
    }
    fileInfo.set(rel, info);
    return info;
  }

  // An index chunk's class and rights: its file's, or for an excerpt filed
  // under a verse, from the writer and tags its location names
  // ("John 14:28 · Writer (430) · Work · [tag; tag]").
  function infoOf(ch) {
    const f = fileOf(ch.path);
    if (!f || f.rule.adapter !== 'verse-commentary' || !ch.loc) return f;
    const parts = ch.loc.split(' · ');
    const last = parts[parts.length - 1];
    const tags = /^\[(.*)\]$/.test(last) ? splitTags(last.slice(1, -1), f.rule.tagJoin || []) : [];
    const author = parts.length > 1 ? parts[1].replace(/\s*\([^)]*\)\s*$/, '').trim() : '';
    const hit = Object.entries(f.rule.tagClasses || {}).find(([, prefixes]) => tags.some(t => prefixes.some(p => t.startsWith(p))));
    const study = (f.rule.studyAuthors || []).includes(author);
    return { ...f, class: hit ? hit[0] : f.class, rights: study ? 'study' : f.rights };
  }

  // Whether the bot may see an index chunk, and through a lookup limited to
  // classes. keepFile is the same test on a file alone, for the search's
  // filter; each chunk is checked again, for its own class.
  const visible = (ch, classes = CITABLE) => { const i = infoOf(ch); return !!i && classes.includes(i.class); };
  const keepFile = (rel, classes) => {
    const f = fileOf(rel);
    if (!f) return false;
    if (f.rule.adapter === 'verse-commentary' && f.rule.tagClasses) return true;
    return classes.includes(f.class);
  };

  // A library index chunk as the model sees it, remembered for the quote
  // check. Its location (verse, writer and tags, heading or pages) is part
  // of the citation, so warnings filed with an excerpt stay in sight.
  function chunkView(ch, maxText = Infinity) {
    seenChunks.set(ch.id, ch);
    const info = infoOf(ch);
    const cut = ch.text.length > maxText;
    const out = {
      id: `c${ch.id}`,
      cite: [ch.title, ch.loc].filter(Boolean).join(', '),
      source: ch.title,
      file: ch.path,
      lines: ch.startLine === ch.endLine ? `${ch.startLine}` : `${ch.startLine}-${ch.endLine}`,
      use: USE[info.class] || USE.ours,
      quoting: QUOTING[info.rights] || QUOTING.study,
    };
    if (info.ocr) out.scan = 'scanned text: check the wording with read_passage before quoting';
    out.text = cut ? `${ch.text.slice(0, maxText)}…` : ch.text;
    if (cut) out.cut = true;
    return out;
  }

  function oneRef(text) {
    const refs = parseReferences(String(text || ''));
    if (!refs.length) throw new Error(`"${String(text).slice(0, 100)}" is not a Bible reference I can read`);
    return refs[0];
  }

  const classesOf = (input) => {
    const asked = Array.isArray(input.classes) ? input.classes.filter(c => CITABLE.includes(c)) : [];
    return asked.length ? asked : CITABLE;
  };

  const run = {
    async search_library(input) {
      const query = String(input.query || '').trim();
      if (!query) throw new Error('the query is empty');
      if (library) {
        const classes = classesOf(input);
        const all = library.index.shelves;
        const shelves = input.shelf ? all.filter(s => s === String(input.shelf)) : all;
        // Over-fetch: an excerpt can be dropped below for its own class.
        const found = shelves.length ? await library.search(query, { n: 30, shelves, keep: rel => keepFile(rel, classes) }) : { hits: [] };
        const chunks = found.hits.map(h => h.chunk).filter(ch => visible(ch, classes)).slice(0, 10);
        if (!chunks.length) {
          onGap({ kind: 'thin', query, detail: { tool: 'search_library', shelf: input.shelf || null, classes: input.classes || null } });
          return { results: [], note: 'Nothing in the library matches. Try other words, or say the library has nothing on it.' };
        }
        return { results: chunks.map(ch => chunkView(ch, LIST_TEXT)) };
      }
      const opts = { classes: classesOf(input), shelves: input.shelf ? [String(input.shelf)] : [], limit: 10 };
      let any = input.match === 'any';
      let hits = R.search(db, query, { ...opts, any });
      if (!hits.length && !any) { any = true; hits = R.search(db, query, { ...opts, any }); }
      if (!hits.length) {
        onGap({ kind: 'thin', query, detail: { tool: 'search_library', shelf: input.shelf || null, classes: input.classes || null } });
        return { matched: null, results: [], note: 'Nothing in the library matches. Try other words, or say the library has nothing on it.' };
      }
      return { matched: any ? 'any' : 'all', results: hits.map(h => view(h, LIST_TEXT)) };
    },

    lookup_verse(input) {
      const ref = oneRef(input.reference);
      const want = Array.isArray(input.translations) ? input.translations.filter(t => translations.includes(t)) : [];
      // Only citable translations: a playbook file of verses names one too.
      const found = translations.length ? R.lookupVerse(db, ref, { translations: want.length ? want : translations })
        .map(t => ({ ...t, verses: t.verses.filter(v => CITABLE.includes(v.class)) })).filter(t => t.verses.length) : [];
      let left = MAX_VERSES;
      const out = [];
      for (const t of found) {
        if (left <= 0) break;
        const verses = t.verses.slice(0, left);
        left -= verses.length;
        const first = verses[0];
        out.push({
          translation: t.translation,
          use: USE[first.class] || USE.ours,
          quoting: QUOTING[first.rights] || QUOTING.study,
          ...(first.source.ocr ? { scan: 'scanned text: check the wording with read_passage before quoting' } : {}),
          ...(t.approx ? { approx: true } : {}),
          verses: verses.map(v => { seen.add(v.id); return { id: String(v.id), cite: v.citation, text: v.text }; }),
        });
      }
      const total = found.reduce((n, t) => n + t.verses.length, 0);
      if (!total) onGap({ kind: 'thin', query: input.reference, detail: { tool: 'lookup_verse' } });
      return { reference: input.reference, translations: out, ...(total > MAX_VERSES ? { note: `Cut at ${MAX_VERSES} of ${total} verses: ask for a shorter range or name translations.` } : {}) };
    },

    commentary_on(input) {
      const ref = oneRef(input.reference);
      const { excerpts, citedBy } = R.commentaryOn(db, ref, { classes: classesOf(input), limit: 10 });
      if (!excerpts.length && !citedBy.length) onGap({ kind: 'thin', query: input.reference, detail: { tool: 'commentary_on' } });
      return { reference: input.reference, excerpts: excerpts.map(p => view(p, LIST_TEXT)), citedBy: citedBy.map(p => view(p, LIST_TEXT)) };
    },

    read_passage(input) {
      const context = Math.max(0, Math.min(3, Number.isInteger(input.context) ? input.context : 0));
      const raw = String(input.id ?? '').trim();
      const c = /^c(\d+)$/.exec(raw);
      if (c) {
        const ch = library && library.chunk(Number(c[1]));
        if (!ch || !visible(ch)) throw new Error(`no passage ${raw}`);
        const near = library.neighbours(ch, context).filter(x => visible(x));
        return {
          passage: chunkView(ch),
          before: near.filter(x => x.ord < ch.ord).map(x => chunkView(x)),
          after: near.filter(x => x.ord > ch.ord).map(x => chunkView(x)),
        };
      }
      if (!/^\d+$/.test(raw)) throw new Error('id must be one from another lookup, such as "1234" or "c1234"');
      const id = Number(raw);
      const got = R.getPassage(db, id, { context });
      const readable = p => CITABLE.includes(p.class) && p.kind !== 'guard';
      if (!got || !readable(got.passage)) throw new Error(`no passage ${id}`);
      const same = list => list.filter(readable).map(p => view(p));
      return { passage: view(got.passage), before: same(got.before), after: same(got.after), sourceLine: got.sourceLine };
    },

    list_sources(input) {
      const all = R.listSources(db, { shelf: input.shelf ? String(input.shelf) : null, query: input.query ? String(input.query) : null, limit: 100_000 })
        .filter(s => CITABLE.includes(s.class));
      const sources = all.slice(0, 50).map(s => ({ path: s.path, title: s.title, shelf: s.shelf, use: USE[s.class], quoting: QUOTING[s.rights] || QUOTING.study, ...(s.translation ? { translation: s.translation } : {}), ...(s.ocr ? { scan: true } : {}), passages: s.passage_count }));
      return { sources, ...(all.length > 50 ? { note: `Showing 50 of ${all.length} sources, in path order: filter by shelf or words to see the rest.` } : {}) };
    },
  };

  async function execute(name, input) {
    if (!Object.hasOwn(run, name)) throw new Error(`there is no tool "${name}"`);
    return JSON.stringify(await run[name](input && typeof input === 'object' ? input : {}));
  }

  // The passages shown so far, in full, for the quote check. A library
  // index chunk's id is "c" and its chunk id, and its source is its file.
  function shown() {
    const rows = [...seenChunks.values()].map(ch => ({ id: `c${ch.id}`, sourceId: `${ch.shelf}/${ch.fileId}`, ord: ch.ord, text: ch.text }));
    if (!seen.size) return rows;
    const ids = [...seen];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      rows.push(...db.prepare(`SELECT id, source_id AS sourceId, ord, text FROM passages WHERE id IN (${part.map(() => '?').join(', ')})`).all(...part));
    }
    return rows;
  }

  return { definitions: definitions(translations, { hybrid: !!library }), execute, shown };
}

module.exports = { CITABLE, createTools };
