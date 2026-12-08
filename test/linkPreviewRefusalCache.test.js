'use strict';

/**
 * A link the server refuses to preview (400 for a host it may not fetch, 403
 * for one the preview allowlist holds back) is remembered like a preview, so
 * redrawing the channel does not ask again and spend a rate-limit slot each
 * time. Network errors and other failures are still retried.
 *
 *   node --test test/linkPreviewRefusalCache.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function setup(answer) {
  const asked = [];
  const fetch = (url) => {
    asked.push(url);
    return answer();
  };
  const context = vm.createContext({ module: { exports: {} }, console, t: (k) => k, fetch, setTimeout });
  const src = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-link-previews.js'), 'utf8');
  vm.runInContext(src.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-link-previews.js' });
  const app = Object.assign(Object.create(context.module.exports), { token: 'tok' });
  return { app, asked };
}

const status = (code) => () => Promise.resolve({ ok: false, status: code, headers: { get: () => null }, json: async () => ({ error: 'refused' }) });

for (const code of [400, 403]) {
  test(`a ${code} refusal is asked for once, and still draws no card`, async () => {
    const { app, asked } = setup(status(code));
    const first = await app._linkPreviewData('https://blocked.test/a');
    const second = await app._linkPreviewData('https://blocked.test/a');
    assert.equal(asked.length, 1);
    assert.ok(!first && !second);
  });
}

test('a server error is not kept, so the next redraw asks again', async () => {
  const { app, asked } = setup(status(500));
  assert.equal(await app._linkPreviewData('https://flaky.test/a'), null);
  assert.equal(await app._linkPreviewData('https://flaky.test/a'), null);
  assert.equal(asked.length, 2);
});

test('a network error is not kept, so the next redraw asks again', async () => {
  const { app, asked } = setup(() => Promise.reject(new TypeError('offline')));
  assert.equal(await app._linkPreviewData('https://flaky.test/a'), null);
  assert.equal(await app._linkPreviewData('https://flaky.test/a'), null);
  assert.equal(asked.length, 2);
});

test('a preview the server answered is kept, as before', async () => {
  const { app, asked } = setup(() => Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ title: 'Page' }) }));
  assert.equal((await app._linkPreviewData('https://ok.test/a')).title, 'Page');
  assert.equal((await app._linkPreviewData('https://ok.test/a')).title, 'Page');
  assert.equal(asked.length, 1);
});
