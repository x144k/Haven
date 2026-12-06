'use strict';

// The server plugins (plugins/*.plugin.js) as /api/plugins lists them: the
// metadata in each file's first comment block, plus a hash of its content.
// The client asks for /plugins/<file>?v=<hash>, so a browser can keep a file
// until it changes (server.js marks those responses immutable). A file is
// read again only when its size or modification time changes; the list used
// to read every plugin file in full on every request.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FIELDS = ['name', 'description', 'author', 'version'];

function parseMeta(content) {
  const meta = {};
  const block = String(content).match(/\/\*\*[\s\S]*?\*\//)?.[0];
  if (!block) return meta;
  for (const field of FIELDS) {
    const match = block.match(new RegExp(`@${field}\\s+(.+)`));
    if (match) meta[field] = match[1].trim();
  }
  return meta;
}

function createPluginCatalog(dir) {
  const cache = new Map(); // file -> { size, mtimeMs, entry }

  function list() {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.plugin.js'));
    const present = new Set(files);
    for (const file of cache.keys()) if (!present.has(file)) cache.delete(file);
    const entries = [];
    for (const file of files) {
      const full = path.join(dir, file);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isFile()) continue;
      const cached = cache.get(file);
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        entries.push(cached.entry);
        continue;
      }
      let content;
      try { content = fs.readFileSync(full); } catch { continue; }
      const hash = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
      const entry = Object.freeze({ file, ...parseMeta(content.toString('utf8')), hash });
      cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, entry });
      entries.push(entry);
    }
    return entries;
  }

  // True when `hash` is the content hash last listed for `file`.
  function isCurrentHash(file, hash) {
    if (typeof hash !== 'string' || !hash) return false;
    return cache.get(String(file))?.entry.hash === hash;
  }

  return { list, isCurrentHash };
}

module.exports = { createPluginCatalog, parseMeta };
