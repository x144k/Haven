'use strict';

// Passage and query vectors from a local embedding model served by
// llama.cpp's llama-server (its OpenAI-style /v1/embeddings endpoint). The
// model runs on this machine, so nothing leaves it and nothing is billed.
//
// Each model family wants its own wording around the text: a retrieval
// prompt on queries, a title line on passages. Vectors are cut to `dims`
// (both supported families are trained so a vector's first dimensions stand
// on their own) and scaled to length 1.

const FAMILIES = {
  // EmbeddingGemma's prompts, from its model card.
  gemma: {
    query: q => `task: search result | query: ${q}`,
    passage: (text, title) => `title: ${title || 'none'} | text: ${text}`,
  },
  // Qwen3-Embedding: an instruction on the query only.
  qwen3: {
    query: q => `Instruct: Given a question or a paraphrase, retrieve the passages of a library that answer it or say it\nQuery:${q}`,
    passage: (text, title) => (title ? `${title}\n${text}` : text),
  },
};

function familyOf(model) {
  const m = String(model).toLowerCase();
  if (m.includes('gemma')) return 'gemma';
  if (m.includes('qwen3')) return 'qwen3';
  throw new Error(`no prompt format for embedding model "${model}"`);
}

function unit(v, dims) {
  const out = new Float32Array(dims);
  let n = 0;
  for (let i = 0; i < dims; i++) { out[i] = v[i]; n += v[i] * v[i]; }
  n = Math.sqrt(n);
  if (n > 0) for (let i = 0; i < dims; i++) out[i] /= n;
  return out;
}

// Characters to keep of a text the server found too long: its share of the
// limit, less a margin, so one retry fits.
const cutTo = (text, tokens, limit) => text.slice(0, Math.floor(text.length * (limit / tokens) * 0.9));

function createEmbedder({ url, model, dims, timeoutMs = 120_000 } = {}) {
  if (!url) throw new Error('embedder: url is required');
  const fam = FAMILIES[familyOf(model)];

  async function post(input) {
    const res = await fetch(new URL('/v1/embeddings', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.text();
    if (!res.ok) {
      let err;
      try { err = JSON.parse(body).error; } catch { /* not JSON */ }
      const e = new Error(`embedding server: ${res.status} ${(err && err.message) || body.slice(0, 200)}`);
      if (err && err.type === 'exceed_context_size_error' && Number.isFinite(err.n_prompt_tokens) && Number.isFinite(err.n_ctx)) {
        e.tooLong = true; e.tokens = err.n_prompt_tokens; e.limit = err.n_ctx;
      }
      // Past the server's batch size, which a model that reads the whole
      // text at once needs it to fit in.
      const m = err && /input \((\d+) tokens\) is too large to process.*batch size: (\d+)/.exec(err.message || '');
      if (m) { e.tooLong = true; e.tokens = +m[1]; e.limit = +m[2]; }
      throw e;
    }
    const data = JSON.parse(body).data;
    if (!Array.isArray(data) || data.length !== input.length) throw new Error('embedding server: wrong number of vectors');
    return data.sort((a, b) => a.index - b.index).map(d => d.embedding);
  }

  // Vectors for texts, in order. A batch with a text over the model's
  // context is retried one text at a time, cutting the long ones.
  async function embedRaw(texts) {
    try {
      return await post(texts);
    } catch (e) {
      if (!e.tooLong) throw e;
    }
    const out = [];
    for (const t of texts) {
      try {
        out.push((await post([t]))[0]);
      } catch (e) {
        if (!e.tooLong) throw e;
        const cut = cutTo(t, e.tokens, e.limit);
        if (!cut) throw new Error(`embedding server: a text of ${e.tokens} tokens cannot be cut to fit ${e.limit}`);
        out.push((await post([cut]))[0]);
      }
    }
    return out;
  }

  const size = (v) => {
    if (dims && dims > v.length) throw new Error(`embedding model ${model} gives ${v.length} dimensions, fewer than the ${dims} asked for`);
    return dims || v.length;
  };
  return {
    model,
    async passages(items) {
      const vs = await embedRaw(items.map(p => fam.passage(p.text, p.title)));
      return vs.map(v => unit(v, size(v)));
    },
    async query(q) {
      const [v] = await embedRaw([fam.query(q)]);
      return unit(v, size(v));
    },
    async health() {
      try {
        const res = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(2000) });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

module.exports = { createEmbedder, familyOf, FAMILIES };
