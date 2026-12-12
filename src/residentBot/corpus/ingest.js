'use strict';

// Build or refresh the resident bot's corpus index from the library its
// profile names. Only what changed is read again: a file whose size and time
// match the index is passed over, one whose bytes hash the same is only
// touched, and files that left the library leave the index. A file is also
// read again when the rule that parses it changes (its parser key: the rule,
// the class and rights settings that apply to it, and PARSER_VERSION), so
// editing the profile or a parser needs no manual rebuild. The library is
// never written to.
//
// A library that is missing or empty (an unmounted drive, say) stops the run
// before anything is removed, and one that goes during the run removes
// nothing, so a refresh can never empty a good index. A file that cannot be
// read is reported and keeps its rows.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ADAPTERS, PARSER_VERSION } = require('./adapters');
const store = require('./store');
const { isSkipped, classOf, adapterFor, under, libRel } = require('../profile');

const EXTENSIONS = new Set(['.md', '.markdown', '.txt']);

// Library-relative paths of every file to index, in a stable order.
// Symbolic links are never followed: the profile's skip, class and rights
// rules go by path, and through a link a file would be judged by the link's
// path rather than its own. Each link met is passed to onLink instead.
function* walk(profile, root, onLink = () => {}, rel = '') {
  const entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true })
    .filter(e => !e.name.startsWith('.'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (isSkipped(profile, r)) continue;
    if (e.isSymbolicLink()) onLink(r);
    else if (e.isDirectory()) yield* walk(profile, root, onLink, r);
    else if (e.isFile() && EXTENSIONS.has(path.extname(e.name).toLowerCase())) yield r;
  }
}

function hasPhrase(line, phrases, { caseless }) {
  if (!line) return false;
  return phrases.some((p) => {
    const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, caseless ? 'iu' : 'u').test(line);
  });
}

const BODY_LINES_FOR_RIGHTS = 400;
const BODY_LINES_FOR_OCR = 10;

// How a source may be quoted: the rule's word, else a study phrase in the
// source line or the first pages, else an open phrase in the source line,
// else the library's default. A rule may set headerFlags: false where the
// source line describes other works rather than this one.
function rightsOf(profile, rule, header, text) {
  if (rule.rights) return rule.rights;
  const lib = profile.library;
  if (rule.headerFlags !== false && hasPhrase(header.sourceLine, lib.studyCopyPhrases, { caseless: true })) return 'study';
  if (lib.studyBodyPhrases.length) {
    const head = text.split('\n', BODY_LINES_FOR_RIGHTS).join('\n');
    if (hasPhrase(head, lib.studyBodyPhrases, { caseless: true })) return 'study';
  }
  if (rule.headerFlags !== false && hasPhrase(header.sourceLine, lib.openPhrases, { caseless: true })) return 'open';
  return lib.defaultRights;
}

function isOcr(profile, rule, header, text) {
  if (rule.ocr !== undefined) return !!rule.ocr;
  const lib = profile.library;
  if (rule.headerFlags !== false && hasPhrase(header.sourceLine, lib.ocrPhrases, { caseless: false })) return true;
  if (!lib.ocrMarkers.length) return false;
  const start = header.start || 0;
  const after = text.split('\n', start + BODY_LINES_FOR_OCR).slice(start).join('\n');
  return lib.ocrMarkers.some(m => after.includes(m));
}

// The source row for one parsed file.
function sourceRow(profile, rel, rule, result, file, text) {
  const header = result.header || {};
  return {
    path: rel,
    shelf: rel.split('/')[0],
    title: header.title || path.basename(rel).replace(/\.[^.]+$/, '').replace(/_/g, ' '),
    source_line: header.sourceLine || null,
    class: rule.class || classOf(profile, rel),
    rights: rightsOf(profile, rule, header, text),
    ocr: isOcr(profile, rule, header, text),
    adapter: rule.adapter,
    translation: result.translation || rule.translation || null,
    versification: rule.versification || null,
    book: result.book || null,
    bytes: file.bytes,
    mtime_ms: file.mtime_ms,
    sha256: file.sha256,
    warnings: result.warnings,
  };
}

// Everything outside a file's bytes that shapes its rows.
function parserKey(profile, rel, rule) {
  const lib = profile.library;
  return crypto.createHash('sha1').update(JSON.stringify({
    v: PARSER_VERSION,
    rule,
    cls: classOf(profile, rel),
    rights: [lib.studyCopyPhrases, lib.studyBodyPhrases, lib.openPhrases, lib.defaultRights, lib.ocrPhrases, lib.ocrMarkers],
  })).digest('hex').slice(0, 16);
}

// Parse one file into its source row and passages without writing anything.
function parseFile(profile, rel, buf, file) {
  const rule = adapterFor(profile, rel);
  const fn = ADAPTERS[rule.adapter];
  if (!fn) throw new Error(`unknown adapter "${rule.adapter}"`);
  const text = buf.toString('utf8');
  const result = fn(text, { rel, rule, profile });
  const source = { ...sourceRow(profile, rel, rule, result, file, text), parser_key: parserKey(profile, rel, rule) };
  return { source, passages: result.passages };
}

// options:
//   db       an open corpus (store.openCorpus); with dryRun it may be null
//   only     library-relative prefixes; files elsewhere are neither read
//            nor removed. One that matches no file and nothing indexed is
//            an error, since a run over nothing looks like success
//   dryRun   parse and report, write nothing
//   force    read every file again, changed or not
//   onFile   called with (rel, outcome) after each file, for progress
function ingest(profile, { db, only = [], dryRun = false, force = false, onFile = () => {} } = {}) {
  const root = profile.library.path;
  let st;
  try { st = fs.statSync(root); } catch { st = null; }
  if (!st || !st.isDirectory()) throw new Error(`the library folder ${root} is missing; is its drive mounted?`);
  // The same form as the profile's paths, so "./b" works and a path that
  // could never match is an error, not a run over nothing.
  const given = only.map(p => String(p).trim());
  const scope = given.map(p => libRel(p, 'only'));
  const inScope = rel => !scope.length || scope.some(p => under(rel, p));

  const known = db ? store.indexedFiles(db) : new Map();
  const seen = new Set();
  const counts = { added: 0, updated: 0, unchanged: 0, touched: 0, removed: 0, failed: 0, passages: 0 };
  const problems = [];
  // What sits at or under a link is kept: a shelf moved to another drive
  // and linked back has not left the library. A link to a file that would
  // never be indexed (a picture, a PDF) is not worth a warning.
  const blocked = new Set();
  const files = [...walk(profile, root, (rel) => {
    const ext = path.extname(rel).toLowerCase();
    if (ext && !EXTENSIONS.has(ext)) {
      let dir = false;
      try { dir = fs.statSync(path.join(root, rel)).isDirectory(); } catch { /* a broken link */ }
      if (!dir) return;
    }
    blocked.add(rel);
    problems.push({ path: rel, warning: 'link not followed', link: true });
  })];
  const found = files.length;
  // Checked before anything is written, so a mistyped scope changes nothing.
  given.forEach((p, i) => {
    const matches = rel => under(rel, scope[i]);
    if (!files.some(matches) && ![...known.keys()].some(matches)) throw new Error(`nothing under --only ${p}`);
  });
  // One file that cannot be read or stored is reported and the run goes
  // on. It stays seen, so its old rows are kept rather than removed.
  const fail = (rel, what, err) => {
    counts.failed++;
    problems.push({ path: rel, warning: `${what}: ${err.message}` });
    onFile(rel, 'failed');
  };
  const write = (rel, fn) => {
    if (dryRun) return true;
    try { fn(); return true; } catch (err) { fail(rel, 'not stored', err); return false; }
  };

  for (const rel of files) {
    if (!inScope(rel)) continue;
    const full = path.join(root, rel);
    const k = known.get(rel);
    const sameRule = k && !force && k.parser_key === parserKey(profile, rel, adapterFor(profile, rel));
    let file;
    let buf = null;
    try {
      const fst = fs.statSync(full);
      file = { bytes: fst.size, mtime_ms: Math.floor(fst.mtimeMs) };
      if (!sameRule || k.bytes !== file.bytes || k.mtime_ms !== file.mtime_ms) {
        buf = fs.readFileSync(full);
        file.sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      }
    } catch (err) {
      // Even ENOENT: a listed file that is now missing may have gone with
      // its drive, so it is kept; the next run removes it if it was deleted.
      seen.add(rel);
      fail(rel, 'not read', err);
      continue;
    }
    seen.add(rel);
    if (buf === null) { counts.unchanged++; onFile(rel, 'unchanged'); continue; }
    if (sameRule && k.sha256 === file.sha256) {
      if (!write(rel, () => store.touchSource(db, rel, file))) continue;
      counts.touched++;
      onFile(rel, 'touched');
      continue;
    }
    let parsed;
    try {
      parsed = parseFile(profile, rel, buf, file);
    } catch (err) {
      fail(rel, 'not indexed', err);
      continue;
    }
    for (const w of parsed.source.warnings) problems.push({ path: rel, warning: w });
    if (!write(rel, () => store.replaceSource(db, parsed.source, parsed.passages))) continue;
    counts.passages += parsed.passages.length;
    counts[k ? 'updated' : 'added']++;
    onFile(rel, k ? 'updated' : 'added');
  }

  // Whether rel is a link the walk did not follow, or sits under one.
  const linked = (rel) => {
    for (let p = rel; p; p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') if (blocked.has(p)) return true;
    return false;
  };
  const gone = [...known.keys()].filter(rel => inScope(rel) && !seen.has(rel) && !linked(rel));
  // A library that went during the run (a drive pulled out) cannot be
  // trusted to have been listed in full, so nothing is removed.
  try { st = fs.statSync(root); } catch { st = null; }
  if (!st || !st.isDirectory()) {
    problems.push({ path: root, warning: 'the library folder went missing during the run; nothing was removed' });
    return { counts, problems };
  }
  // Nothing at all under the root looks like a drive that is not there,
  // not a library someone emptied. One emptied shelf under "only" is fine.
  if (gone.length && !found) {
    throw new Error(`no files found under ${root}, but the index holds ${gone.length}; nothing was removed`);
  }
  for (const rel of gone) {
    if (!dryRun) store.removeSource(db, rel);
    counts.removed++;
    onFile(rel, 'removed');
  }
  return { counts, problems };
}

module.exports = { ingest, walk, parseFile, rightsOf, isOcr };
