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

const R = require('./corpus/retrieve');
const { parseReferences } = require('./corpus/refs');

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

function definitions(translations) {
  const classes = { type: 'array', items: { type: 'string', enum: CITABLE }, description: `Only these kinds of source: ${CITABLE.map(c => `"${c}" (${USE[c]})`).join('; ')}. Leave out for all.` };
  const strict = (name, description, properties, required) => ({
    name, description, strict: true,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
  });
  return [
    strict('search_library',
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
        id: { type: 'integer', description: 'The passage id from another lookup.' },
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

function createTools(db, { onGap = () => {} } = {}) {
  const translations = db.prepare(`SELECT DISTINCT translation FROM sources WHERE adapter = 'scripture-book' AND translation IS NOT NULL
    AND class IN (${CITABLE.map(() => '?').join(', ')}) ORDER BY translation`).all(...CITABLE).map(r => r.translation);
  const seen = new Set();

  // A passage as the model sees it, remembered for the quote check.
  function view(p, maxText = Infinity) {
    seen.add(p.id);
    const cut = p.text.length > maxText;
    const out = {
      id: p.id,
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
    search_library(input) {
      const query = String(input.query || '').trim();
      if (!query) throw new Error('the query is empty');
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
          verses: verses.map(v => { seen.add(v.id); return { id: v.id, cite: v.citation, text: v.text }; }),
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
      const id = Number(input.id);
      if (!Number.isInteger(id)) throw new Error('id must be a whole number');
      const context = Math.max(0, Math.min(3, Number.isInteger(input.context) ? input.context : 0));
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
    return JSON.stringify(run[name](input && typeof input === 'object' ? input : {}));
  }

  // The passages shown so far, in full, for the quote check.
  function shown() {
    if (!seen.size) return [];
    const ids = [...seen];
    const rows = [];
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      rows.push(...db.prepare(`SELECT id, source_id AS sourceId, ord, text FROM passages WHERE id IN (${part.map(() => '?').join(', ')})`).all(...part));
    }
    return rows;
  }

  return { definitions: definitions(translations), execute, shown };
}

module.exports = { CITABLE, createTools };
