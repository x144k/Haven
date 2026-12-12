'use strict';

// Passage vectors for a library index, kept in the bot's private folder, one
// set of files per shelf:
//   <shelf>.json   { built, model, dims, n, idStart, nChunks }
//   <shelf>.ids    Uint32 chunk ids, ascending
//   <shelf>.i8     Int8 vectors, n x dims, row-major
//   <shelf>.scale  Float32 per-row scale: vector = i8 * scale
//   <shelf>.hash   8 bytes per row: the start of the SHA-1 of the text
//                  embedded, so a rebuilt index reuses the vectors of
//                  every chunk whose text did not change
// A shelf's vectors count only while its "built" matches the shelf's own
// stamp in the index manifest: chunk ids are stable within one build of a
// shelf, and a rebuild may renumber them. When the
// build changes, re-keying maps the new chunk ids to the stored vectors by
// text hash and embeds only the text that is new.
//
// Vectors are written to <shelf>.part.* as they come, so a long run that
// stops resumes where it left off, and are renamed into place at the end,
// <shelf>.json last: it is removed first, so a crash halfway through the
// renames leaves a shelf with no vectors rather than mismatched ones.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const EXT = ['ids', 'i8', 'scale', 'hash'];
const rowBytes = (e, dims) => ({ ids: 4, i8: dims, scale: 4, hash: 8 }[e]);
const files = (dir, shelf, part = false) => Object.fromEntries(EXT.map(e => [e, path.join(dir, `${shelf}${part ? '.part' : ''}.${e}`)]));

const textHash = s => crypto.createHash('sha1').update(s).digest().subarray(0, 8);

function quantize(v) {
  let max = 0;
  for (let i = 0; i < v.length; i++) max = Math.max(max, Math.abs(v[i]));
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] / scale);
  return { q, scale };
}

function readMeta(dir, shelf) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${shelf}.json`), 'utf8')); } catch { return null; }
}

// A shelf's stored vectors, or null.
function loadShelf(dir, shelf) {
  const meta = readMeta(dir, shelf);
  if (!meta) return null;
  const f = files(dir, shelf);
  const buf = e => fs.readFileSync(f[e]);
  const ids = buf('ids'); const i8 = buf('i8'); const scale = buf('scale'); const hash = buf('hash');
  const n = meta.n;
  if (ids.length !== n * 4 || i8.length !== n * meta.dims || scale.length !== n * 4 || hash.length !== n * 8) throw new Error(`vectors for ${shelf}: files do not match ${shelf}.json`);
  return {
    meta,
    ids: new Uint32Array(ids.buffer, ids.byteOffset, n),
    i8: new Int8Array(i8.buffer, i8.byteOffset, n * meta.dims),
    scale: new Float32Array(scale.buffer, scale.byteOffset, n),
    hash,
  };
}

// Embeds (or re-keys) one shelf of the index into dir. passageText(chunk)
// gives { text, title } as the embedder should see it. onProgress(done,
// total) reports. Returns { embedded, reused, n }.
async function buildShelf({ dir, index, shelf, embedder, dims, batch = 32, concurrency = 4, onProgress = () => {}, passageText }) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const total = index.manifest.shards[shelf].n_chunks;
  const built = index.manifest.shards[shelf].built;

  // Vectors to reuse: the shelf's current ones, from any build, by hash.
  const reuse = new Map();
  const old = (() => { try { return loadShelf(dir, shelf); } catch { return null; } })();
  if (old && old.meta.model === embedder.model && old.meta.dims === dims) {
    for (let r = 0; r < old.meta.n; r++) reuse.set(old.hash.toString('latin1', r * 8, r * 8 + 8), r);
  }

  // Resume a run of the same build, model and size; start over otherwise.
  const part = files(dir, shelf, true);
  const partMeta = path.join(dir, `${shelf}.part.json`);
  let doneN = 0;
  let lastId = 0;
  const pm = (() => { try { return JSON.parse(fs.readFileSync(partMeta, 'utf8')); } catch { return null; } })();
  if (pm && pm.built === built && pm.model === embedder.model && pm.dims === dims && fs.existsSync(part.ids)) {
    // Whole rows in every file: a run cut off between writes leaves some
    // files a page longer than others.
    doneN = Math.min(...EXT.map(e => (fs.existsSync(part[e]) ? Math.floor(fs.statSync(part[e]).size / rowBytes(e, dims)) : 0)));
    for (const e of EXT) {
      if (fs.existsSync(part[e])) fs.truncateSync(part[e], doneN * rowBytes(e, dims));
      else fs.writeFileSync(part[e], Buffer.alloc(0), { mode: 0o600 });
    }
    if (doneN) {
      const b = Buffer.alloc(4);
      const fd = fs.openSync(part.ids, 'r');
      fs.readSync(fd, b, 0, 4, (doneN - 1) * 4);
      fs.closeSync(fd);
      lastId = b.readUInt32LE(0);
    }
  } else {
    for (const e of EXT) fs.writeFileSync(part[e], Buffer.alloc(0), { mode: 0o600 });
    fs.writeFileSync(partMeta, JSON.stringify({ built, model: embedder.model, dims }), { mode: 0o600 });
  }
  const fds = Object.fromEntries(EXT.map(e => [e, fs.openSync(part[e], 'a')]));

  let embedded = 0;
  let reused = 0;
  try {
    // Pages of chunks; within a page, batches go to the server in parallel
    // and are written in id order.
    const pageSize = batch * concurrency * 4;
    let pageItems = [];
    const flush = async () => {
      const items = pageItems;
      pageItems = [];
      const need = items.filter(it => !it.reuse);
      const vecs = new Map();
      let next = 0;
      const batches = [];
      for (let i = 0; i < need.length; i += batch) batches.push(need.slice(i, i + batch));
      await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
        while (next < batches.length) {
          const b = batches[next++];
          const vs = await embedder.passages(b.map(it => it.input));
          b.forEach((it, j) => vecs.set(it.id, vs[j]));
        }
      }));
      const ids = Buffer.alloc(items.length * 4);
      const i8 = Buffer.alloc(items.length * dims);
      const sc = Buffer.alloc(items.length * 4);
      const hs = Buffer.alloc(items.length * 8);
      items.forEach((it, j) => {
        ids.writeUInt32LE(it.id, j * 4);
        it.hash.copy(hs, j * 8);
        if (it.reuse !== undefined) {
          const r = it.reuse;
          Buffer.from(old.i8.buffer, old.i8.byteOffset + r * dims, dims).copy(i8, j * dims);
          sc.writeFloatLE(old.scale[r], j * 4);
          reused++;
        } else {
          const v = vecs.get(it.id);
          if (!v || v.length !== dims) throw new Error(`the embedder gave a vector of ${v ? v.length : 0} dimensions, not ${dims}`);
          const { q, scale } = quantize(v);
          Buffer.from(q.buffer).copy(i8, j * dims);
          sc.writeFloatLE(scale, j * 4);
          embedded++;
        }
      });
      fs.writeSync(fds.ids, ids); fs.writeSync(fds.i8, i8); fs.writeSync(fds.scale, sc); fs.writeSync(fds.hash, hs);
      doneN += items.length;
      onProgress(doneN, total);
    };
    for (const ch of index.chunks(shelf)) {
      if (ch.id <= lastId) continue;
      const input = passageText(ch);
      const hash = textHash(`${input.title}\n${input.text}`);
      const r = reuse.get(hash.toString('latin1'));
      pageItems.push({ id: ch.id, input, hash, reuse: r });
      if (pageItems.length >= pageSize) await flush();
    }
    if (pageItems.length) await flush();
  } finally {
    for (const fd of Object.values(fds)) fs.closeSync(fd);
  }

  const n = Math.floor(fs.statSync(part.ids).size / 4);
  const fin = files(dir, shelf);
  fs.rmSync(path.join(dir, `${shelf}.json`), { force: true });
  for (const e of EXT) fs.renameSync(part[e], fin[e]);
  const meta = { built, model: embedder.model, dims, n, idStart: index.manifest.shards[shelf].id_start, nChunks: total };
  fs.writeFileSync(path.join(dir, `${shelf}.json`), JSON.stringify(meta), { mode: 0o600 });
  fs.rmSync(partMeta, { force: true });
  return { embedded, reused, n };
}

// The best k rows of one loaded shelf for unit query vector q (Float32,
// dims long) as { id, score }, cosine similarity. keep(id), when given,
// filters rows.
function searchShelf(sv, q, k, keep = null) {
  const d = sv.meta.dims;
  const { i8, scale, ids } = sv;
  const n = sv.meta.n;
  // A small sorted list beats a heap for k <= 100.
  const topS = new Float64Array(k).fill(-Infinity);
  const topR = new Int32Array(k).fill(-1);
  // Four sums at once: a quarter faster than one in V8.
  const d4 = d - (d % 4);
  for (let r = 0, o = 0; r < n; r++, o += d) {
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
    for (let j = 0; j < d4; j += 4) {
      s0 += i8[o + j] * q[j]; s1 += i8[o + j + 1] * q[j + 1];
      s2 += i8[o + j + 2] * q[j + 2]; s3 += i8[o + j + 3] * q[j + 3];
    }
    for (let j = d4; j < d; j++) s0 += i8[o + j] * q[j];
    const s = (s0 + s1 + s2 + s3) * scale[r];
    if (s <= topS[k - 1]) continue;
    if (keep && !keep(ids[r])) continue;
    let i = k - 1;
    while (i > 0 && topS[i - 1] < s) { topS[i] = topS[i - 1]; topR[i] = topR[i - 1]; i--; }
    topS[i] = s; topR[i] = r;
  }
  const out = [];
  for (let i = 0; i < k && topR[i] >= 0; i++) out.push({ id: ids[topR[i]], score: topS[i] });
  return out;
}

module.exports = { loadShelf, buildShelf, searchShelf, readMeta, quantize, textHash };
