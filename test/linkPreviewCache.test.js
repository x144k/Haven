'use strict';

// The server caches link previews under the ?url= it was asked for. Pruning
// only by age let one member fill it with distinct URLs for half an hour;
// past 500 entries the oldest now goes.

const assert = require('node:assert/strict');
const test = require('node:test');

const fetched = [];
let contentType = 'text/html';
const stub = (rel, exports) => {
  const file = require.resolve(rel);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
stub('../src/auth', { verifyToken: (t) => (t === 'good' ? { id: 1 } : null) });
stub('../src/webhookCallback', { resolveCallbackDestination: async () => {} });
stub('../src/safeFetch', {
  safeGet: async (url) => {
    fetched.push(url);
    return { url, status: 200, headers: { 'content-type': contentType }, body: Buffer.from('<title>Page</title>') };
  },
});
stub('../src/mediaProxy', { loadIndex() {} });
stub('../src/automod', { previewAllowed: () => true });
const registerLinkPreview = require('../src/routes/link-preview');

// The route's limiter cleanup timers live as long as the process.
const intervals = [];
const nativeSetInterval = global.setInterval;
test.after(() => intervals.forEach(clearInterval));

function setup() {
  const routes = {};
  const app = { get: (p, ...fns) => { routes[p] = fns.at(-1); }, set() {} };
  const timerMock = test.mock.method(global, 'setInterval', (...args) => {
    const timer = nativeSetInterval(...args);
    intervals.push(timer);
    return timer;
  });
  try { registerLinkPreview({ app }); } finally { timerMock.mock.restore(); }
  let n = 0;
  // A fresh address each time, so the 60/min limiter never answers.
  return (url) => new Promise((resolve) => {
    const res = { statusCode: 200, set() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { resolve({ status: this.statusCode, body: b }); } };
    routes['/api/link-preview']({ headers: { authorization: 'Bearer good' }, query: { url }, ip: `10.0.${n >> 8}.${n++ & 255}` }, res);
  });
}

for (const [kind, type] of [['pages', 'text/html'], ['non-HTML answers', 'image/png']]) {
  test(`link preview cache keeps at most 500 ${kind}`, async () => {
    contentType = type;
    const call = setup();
    const url = (i) => `https://example.com/p/${i}`;
    for (let i = 0; i <= 500; i++) assert.equal((await call(url(i))).status, 200);
    fetched.length = 0;

    await call(url(500));
    assert.deepEqual(fetched, [], 'the newest entry is still served from the cache');
    await call(url(0));
    assert.deepEqual(fetched, [url(0)], 'the oldest entry was dropped and is fetched again');
  });
}
