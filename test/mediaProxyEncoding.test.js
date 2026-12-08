'use strict';

// The media proxy (src/mediaProxy.js) asks for images unencoded and does not
// inflate a gzip reply. 20 MB of zeros gzips to about 20 KB, so a member's own
// server could otherwise fill the cache while sending a thousandth of it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

// mediaProxy loads the data folder paths: keep them away from a real server's.
process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-media-encoding-'));
const mediaProxy = require('../src/mediaProxy');

test('the media proxy asks for an image unencoded and caches nothing from a gzip reply', async t => {
  // safeGet's deadline is a timer; mocked, it cannot keep the run open.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const zeros = zlib.gzipSync(Buffer.alloc(1024 * 1024));
  let asked = null;
  const server = http.createServer((req, res) => {
    asked = req.headers['accept-encoding'];
    // A hostile host sends gzip whatever it was asked for.
    res.writeHead(200, { 'content-type': 'image/png', 'content-encoding': 'gzip' });
    res.end(zeros);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  // "img.test" stands in for a public host (it is really this test server).
  const resolve = async (url) => ({ url: new URL(url), address: '127.0.0.1', family: 4 });
  try {
    await assert.rejects(
      mediaProxy.fetchAndCache(`http://img.test:${server.address().port}/a.png`, { resolve }),
      /content-encoding/);
    assert.equal(asked, 'identity');
    assert.deepEqual(fs.readdirSync(mediaProxy.CACHE_DIR), []);
  } finally { server.close(); }
});
