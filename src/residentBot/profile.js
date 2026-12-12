'use strict';

// The resident bot's private profile: who the bot is and what it reads. It
// lives in Haven's data folder (resident-bot/ under HAVEN_DATA_DIR), never in
// the code folder, because it names the bot, points at a private library and
// carries the persona. This repository holds only the engine.
//
// profile.json:
//   {
//     "name": "...",                      the bot's username and display name
//     "library": {
//       "path": "/abs/path/to/library",   a folder of Markdown sources, read only
//       "skip": ["drafts", "notes/x.md"], folders or files left out of the index
//       "skipNames": ["README.md"],       file or folder names left out wherever they are
//       "classes": {                      how the bot may use a shelf; the longest
//         "witness": ["opponents"],       matching prefix wins, anything else is
//         "playbook": ["playbook"]        "ours" (or "defaultClass")
//       },
//       "adapters": [                     how a shelf is parsed (see corpus/adapters.js);
//         { "match": "bible/KJV", "adapter": "scripture-book",
//           "translation": "KJV", "versification": "kjv" }
//       ],
//       "studyCopyPhrases": ["private study copy"],  in the source line: quote briefly
//       "studyBodyPhrases": ["All rights reserved"], the same, in the first pages
//       "openPhrases": ["public domain"],            in the source line: free to quote
//       "defaultRights": "study",                    with none of these ("open" if unset)
//       "ocrPhrases": ["OCR"],                       in the source line: text is a scan
//       "ocrMarkers": ["[OCR-UNVERIFIED]"],          the same, in the first body lines
//       "dropLines": ["^Downloaded from "]           regexes dropped from every file
//                                                    (watermarks, rulers), before
//                                                    each rule's own dropLines
//     },
//     "corpusPath": "...", "shelfPath": "..."  optional; default beside profile.json
//     "libraryIndex": {                   optional: a search index of the library,
//       "path": "/abs/path/to/index",     built elsewhere and read only (see
//                                         corpus/libraryIndex.js)
//       "embedding": {                    optional: passage vectors from a local
//         "url": "http://127.0.0.1:8091", embedding server (llama-server), kept
//         "model": "embeddinggemma-...",  under vectorPath, default "vectors"
//         "dims": 512                     beside profile.json
//       },
//       "vectorPath": "..."
//     }
//   }
//
// Every path in the library section is relative to library.path and uses
// "/". It is a prefix ("bible/KJV" covers everything under it) or a pattern
// where * stands for part of one folder or file name and ** for any number
// of folders ("others/**/Transcripts").

const fs = require('fs');
const path = require('path');

// ours: the bot's own side's sources; witness: the other side's, quoted as
// theirs; reference: scholarship and tools, cited for facts rather than
// authority; playbook: working notes on how to argue, never cited.
const CLASSES = ['ours', 'witness', 'reference', 'playbook'];

function profileDir(dataDir) {
  return path.join(dataDir, 'resident-bot');
}

// A relative library path in one form: forward slashes, no leading "./" or
// "/", no trailing slash.
function cleanRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, '');
}

// A library path in that form. One that is absolute or climbs with "..",
// has a "." or empty part ("a/./b", "a//b") or starts with "~/" (a home
// folder the shell never expanded) could never match a library-relative
// path, so it is refused rather than kept as a rule that silently does
// nothing. "" (from "./") is the whole library.
function libRel(p, what) {
  const s = String(p).replace(/\\/g, '/');
  if (path.isAbsolute(s) || s.split('/').includes('..')) {
    throw new Error(`${what}: "${p}" must be relative to library.path, with no ".."`);
  }
  const rel = cleanRel(s);
  if (rel && rel.split('/').some(part => part === '.' || part === '')) {
    throw new Error(`${what}: "${p}" has a "." or empty part, so it could never match`);
  }
  if (rel === '~' || rel.startsWith('~/')) throw new Error(`${what}: "${p}" starts with "~/", but paths are relative to library.path`);
  return rel;
}

function strings(list, what) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.some(x => typeof x !== 'string' || !x.trim())) {
    throw new Error(`${what} must be a list of non-empty strings`);
  }
  return list.map(x => x.trim());
}

function paths(list, what) {
  return strings(list, what).map(p => libRel(p, what));
}

// skipNames are matched against one part of a path at a time.
function names(list, what) {
  return strings(list, what).map((n) => {
    if (/[/\\]/.test(n) || n === '.' || n === '..') throw new Error(`${what}: "${n}" must be a file or folder name, not a path`);
    return n;
  });
}

function rights(v, what = 'library.defaultRights') {
  if (v === undefined) return 'open';
  if (v !== 'open' && v !== 'study') throw new Error(`${what} must be "open" or "study"`);
  return v;
}

// A rule's own settings that would otherwise be stored or used unchecked.
// null counts as unset, as it does where they are used.
function checkRule(a, what) {
  if (a.class != null && !CLASSES.includes(a.class)) throw new Error(`${what}.class: unknown class "${a.class}" (use ${CLASSES.join(', ')})`);
  if (a.rights != null) rights(a.rights, `${what}.rights`);
  if (a.maxChars != null && !(Number.isInteger(a.maxChars) && a.maxChars > 0)) throw new Error(`${what}.maxChars must be a whole number above 0`);
  // 0 is allowed: no passage is too short to stand alone.
  if (a.minChars != null && !(Number.isInteger(a.minChars) && a.minChars >= 0)) throw new Error(`${what}.minChars must be a whole number, 0 or more`);
}

// Check a parsed profile and fill in defaults. Throws with what to fix.
function normalizeProfile(raw, dir) {
  if (!raw || typeof raw !== 'object') throw new Error('profile.json must hold an object');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) throw new Error('name must be 3 to 20 letters, numbers or underscores');
  const lib = raw.library || {};
  if (typeof lib.path !== 'string' || !path.isAbsolute(lib.path)) throw new Error('library.path must be an absolute path');
  const classes = {};
  for (const [cls, prefixes] of Object.entries(lib.classes || {})) {
    if (!CLASSES.includes(cls)) throw new Error(`library.classes: unknown class "${cls}" (use ${CLASSES.join(', ')})`);
    classes[cls] = paths(prefixes, `library.classes.${cls}`);
  }
  const defaultClass = lib.defaultClass || 'ours';
  if (!CLASSES.includes(defaultClass)) throw new Error(`library.defaultClass must be one of ${CLASSES.join(', ')}`);
  if (lib.adapters !== undefined && !Array.isArray(lib.adapters)) throw new Error('library.adapters must be a list');
  const dropLines = strings(lib.dropLines, 'library.dropLines');
  const withGlobal = r => (dropLines.length ? { ...r, dropLines: [...dropLines, ...(r.dropLines || [])] } : r);
  const adapters = (lib.adapters || []).map((a, i) => {
    if (!a || typeof a.match !== 'string' || typeof a.adapter !== 'string') throw new Error(`library.adapters[${i}] needs "match" and "adapter"`);
    checkRule(a, `library.adapters[${i}]`);
    return withGlobal({ ...a, match: libRel(a.match, `library.adapters[${i}].match`) });
  });
  const resolve = (p, fallback) => (typeof p === 'string' && p ? path.resolve(dir, p) : path.join(dir, fallback));
  const corpusPath = resolve(raw.corpusPath, 'corpus.db');
  const shelfPath = resolve(raw.shelfPath, 'shelf.db');
  // The shelf cannot be rebuilt; the corpus is deleted and rebuilt freely.
  if (corpusPath === shelfPath) throw new Error('corpusPath and shelfPath must be different files');
  const libraryIndex = indexSettings(raw.libraryIndex, dir);
  const skip = paths(lib.skip, 'library.skip');
  // "" would skip everything; classes and adapters may use it as a catch-all.
  if (skip.includes('')) throw new Error('library.skip: an empty path ("./") would skip the whole library');
  return {
    name,
    library: {
      path: path.resolve(lib.path),
      skip,
      skipNames: names(lib.skipNames, 'library.skipNames'),
      classes,
      defaultClass,
      adapters,
      defaultRule: withGlobal({ match: '', adapter: 'prose' }),
      studyCopyPhrases: strings(lib.studyCopyPhrases, 'library.studyCopyPhrases'),
      studyBodyPhrases: strings(lib.studyBodyPhrases, 'library.studyBodyPhrases'),
      openPhrases: strings(lib.openPhrases, 'library.openPhrases'),
      defaultRights: rights(lib.defaultRights),
      ocrPhrases: strings(lib.ocrPhrases, 'library.ocrPhrases'),
      ocrMarkers: strings(lib.ocrMarkers, 'library.ocrMarkers'),
    },
    corpusPath,
    shelfPath,
    libraryIndex,
    dir,
  };
}

// The libraryIndex section, checked, or null when there is none.
function indexSettings(raw, dir) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || typeof raw.path !== 'string' || !path.isAbsolute(raw.path)) throw new Error('libraryIndex.path must be an absolute path');
  let embedding = null;
  if (raw.embedding !== undefined && raw.embedding !== null) {
    const e = raw.embedding;
    let url;
    try { url = new URL(e.url); } catch { url = null; }
    if (!url || !/^https?:$/.test(url.protocol)) throw new Error('libraryIndex.embedding.url must be an http address');
    if (typeof e.model !== 'string' || !e.model.trim()) throw new Error('libraryIndex.embedding.model must name the model the server runs');
    if (!(Number.isInteger(e.dims) && e.dims > 0)) throw new Error('libraryIndex.embedding.dims must be a whole number above 0');
    embedding = { url: url.href, model: e.model.trim(), dims: e.dims };
  }
  const base = typeof raw.vectorPath === 'string' && raw.vectorPath ? path.resolve(dir, raw.vectorPath) : path.join(dir, 'vectors');
  // One folder per model and size, so switching either keeps the other's.
  const vectorDir = embedding ? path.join(base, `${embedding.model.replace(/[^A-Za-z0-9._-]+/g, '_')}-${embedding.dims}`) : null;
  return { path: path.resolve(raw.path), embedding, vectorDir };
}

function loadProfile(dir) {
  const file = path.join(dir, 'profile.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
  return normalizeProfile(raw, dir);
}

const globs = new Map();
// Whether rel (a file or folder) sits at or under prefix, which may hold *
// and ** (see above).
function under(rel, prefix) {
  if (prefix === '') return true;
  if (!prefix.includes('*')) return rel === prefix || rel.startsWith(prefix + '/');
  let re = globs.get(prefix);
  if (!re) {
    const src = prefix.split(/(\*\*\/|\*\*|\*)/).map((part) => {
      if (part === '**/') return '(?:[^/]+/)*';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }).join('');
    re = new RegExp(`^${src}(?:/|$)`);
    globs.set(prefix, re);
  }
  return re.test(rel);
}

// The longest prefix in list that rel sits under, or null.
function longestMatch(rel, list, key = (x) => x) {
  let best = null;
  for (const item of list) {
    const p = key(item);
    if (under(rel, p) && (best === null || p.length > key(best).length)) best = item;
  }
  return best;
}

function isSkipped(profile, rel) {
  const { skip, skipNames } = profile.library;
  return skip.some(p => under(rel, p)) || rel.split('/').some(part => skipNames.includes(part));
}

function classOf(profile, rel) {
  let best = null;
  for (const [cls, prefixes] of Object.entries(profile.library.classes)) {
    const p = longestMatch(rel, prefixes);
    if (p !== null && (best === null || p.length > best.p.length)) best = { cls, p };
  }
  return best ? best.cls : profile.library.defaultClass;
}

// The adapter rule for a file: the longest matching "match", or the default
// prose reader.
function adapterFor(profile, rel) {
  return longestMatch(rel, profile.library.adapters, a => a.match) || profile.library.defaultRule;
}

module.exports = { CLASSES, profileDir, cleanRel, libRel, under, normalizeProfile, loadProfile, isSkipped, classOf, adapterFor };
