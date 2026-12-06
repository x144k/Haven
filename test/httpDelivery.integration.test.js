'use strict';

// How the server delivers pages and files: text goes out compressed to a
// browser that accepts it, and a browser that already holds the app page gets
// a 304 instead of the whole page again.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const zlib = require('node:zlib');
const { createHarness } = require('./socketServerHarness');

const PORT = 3787;
const h = createHarness(PORT, 'http-delivery');
test.before(() => h.start());
test.after(() => h.stop());

function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: 'localhost', port: PORT, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('scripts, styles, the locale and the app page go out compressed', async () => {
  for (const path of ['/app', '/js/app.js', '/css/style.css', '/locales/en.json']) {
    const plain = await get(path);
    assert.equal(plain.status, 200, path);
    assert.equal(plain.headers['content-encoding'], undefined, `${path} stays plain for a client that asks for nothing`);
    const gzipped = await get(path, { 'Accept-Encoding': 'gzip' });
    assert.equal(gzipped.headers['content-encoding'], 'gzip', path);
    assert.ok(gzipped.body.length < plain.body.length / 2, `${path} is less than half its size`);
    assert.deepEqual(zlib.gunzipSync(gzipped.body), plain.body, `${path} unpacks to the same bytes`);
    const brotli = await get(path, { 'Accept-Encoding': 'gzip, deflate, br' });
    assert.equal(brotli.headers['content-encoding'], 'br', path);
    assert.deepEqual(zlib.brotliDecompressSync(brotli.body), plain.body, path);
  }
});

test('a picture is sent as it is', async () => {
  const png = await get('/games/bird-avatar.png', { 'Accept-Encoding': 'gzip, br' });
  assert.equal(png.status, 200);
  assert.equal(png.headers['content-encoding'], undefined, 'a PNG is already compressed');
});

test('a browser that already holds the app page gets a 304', async () => {
  const first = await get('/app', { 'Accept-Encoding': 'gzip' });
  assert.match(first.headers.etag, /^W\//);
  const again = await get('/app', { 'Accept-Encoding': 'gzip', 'If-None-Match': first.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
});
