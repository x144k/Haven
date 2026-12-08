'use strict';

// The media proxy (src/mediaProxy.js) writes nothing to its cache while the
// data disk is down to the reserve that keeps the database writable
// (src/diskGuard.js). The image it fetched still reaches whoever asked.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// mediaProxy loads the data folder paths: keep them away from a real server's.
process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-media-reserve-'));
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const stub = (rel, exports) => {
  const file = require.resolve(rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('../src/safeFetch', {
  safeGet: async () => ({ status: 200, headers: { 'content-type': 'image/png' }, body: png }),
});
stub('../src/auth', { verifyToken: () => null });
stub('../src/database', { getDb: () => ({}) });
const diskGuard = require('../src/diskGuard');
const mediaProxy = require('../src/mediaProxy');
const registerLinkPreview = require('../src/routes/link-preview');

test('the media proxy serves an image but caches nothing while the disk is down to its reserve', async t => {
  // The route's limiter cleanup timers would otherwise keep the run open.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const routes = {};
  registerLinkPreview({ app: { get: (p, ...fns) => { routes[p] = fns.at(-1); }, set() {} } });
  t.mock.method(mediaProxy, 'verifyTokenAsync', async () => 1);
  const headroom = t.mock.method(diskGuard, 'hasHeadroom', () => false);
  const ask = () => new Promise((resolve) => {
    const res = {
      statusCode: 200, set() { return this; }, status(c) { this.statusCode = c; return this; },
      json(b) { resolve({ status: this.statusCode, json: b }); },
      end: (body) => resolve({ body }),
      sendFile: (file) => resolve({ file }),
    };
    routes['/api/media-proxy']({ query: { url: 'https://img.test/a.png', mt: 'token' } }, res);
  });

  assert.deepEqual(await ask(), { body: png });
  assert.deepEqual(headroom.mock.calls.map(c => c.arguments), [[png.length]]);
  assert.deepEqual(fs.readdirSync(mediaProxy.CACHE_DIR), []);
  assert.deepEqual(mediaProxy.stats(), { items: 0, bytes: 0, dir: mediaProxy.CACHE_DIR });

  // With room again, the same image is fetched and kept.
  headroom.mock.mockImplementation(() => true);
  const { file } = await ask();
  assert.equal(path.dirname(file), mediaProxy.CACHE_DIR);
  assert.deepEqual(fs.readFileSync(file), png);
  assert.deepEqual(mediaProxy.stats(), { items: 1, bytes: png.length, dir: mediaProxy.CACHE_DIR });
});
