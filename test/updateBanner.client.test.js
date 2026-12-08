'use strict';
// The update banner gets the latest release from this server's
// /api/version. Each member's browser used to ask api.github.com itself, on
// every load and every 30 minutes, which told GitHub the member's address and
// this server's name.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const ZIP = 'https://github.com/ancsemi/Haven/releases/download/v4.32.0/Haven-4.32.0.zip';

async function setup(t, latest) {
  const { default: platform } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-platform.js')).href);
  const urls = [];
  const banner = { style: {}, title: '', href: '', text: { textContent: '' } };
  banner.querySelector = () => banner.text;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.t = (key, vars) => `${key}:${vars.version || vars.remote}`;
  global.document = { getElementById: (id) => (id === 'update-banner' ? banner : null) };
  global.fetch = async (url) => {
    urls.push(url);
    // Anything else gets a GitHub-shaped answer, so a stray request shows up
    // in urls rather than as an error.
    const body = url === '/api/version'
      ? { version: '4.31.0', latest }
      : { tag_name: 'v4.32.0', html_url: 'https://github.com/ancsemi/Haven/releases/tag/v4.32.0', assets: [{ name: 'Haven-4.32.0.zip', browser_download_url: ZIP }] };
    return { ok: true, json: async () => body };
  };
  t.after(() => { delete global.t; delete global.document; delete global.fetch; });
  const app = new Proxy(Object.assign({
    _pendingUpdate: null,
    _updateCheckTimer: null,
    serverSettings: { update_banner_admin_only: 'false', update_channel_early: 'false' },
    user: { isAdmin: false },
  }, platform), { get: (target, k) => (k in target ? target[k] : () => {}) });
  return { app, urls, banner };
}

test('the update banner asks only this server, never GitHub', async (t) => {
  const { app, urls, banner } = await setup(t, { version: '4.32.0', url: ZIP });
  await app._checkForUpdates();
  assert.deepEqual(urls, ['/api/version']);
  assert.equal(banner.style.display, 'inline-flex');
  assert.equal(banner.href, ZIP);
  assert.equal(banner.text.textContent, 'header.update_text:4.32.0');
});

test('the banner stays hidden when this server is already on the latest release', async (t) => {
  const { app, urls, banner } = await setup(t, { version: '4.31.0', url: ZIP });
  await app._checkForUpdates();
  assert.deepEqual(urls, ['/api/version']);
  assert.equal(banner.style.display, 'none');
});

test('a server that could not reach GitHub shows no banner, and the browser does not try GitHub itself', async (t) => {
  const { app, urls, banner } = await setup(t, null);
  await app._checkForUpdates();
  assert.deepEqual(urls, ['/api/version']);
  assert.equal(banner.style.display, undefined);
});

test('the check keeps running every 30 minutes while the server cannot reach GitHub', async (t) => {
  const { app, urls, banner } = await setup(t, null);
  await app._checkForUpdates();
  await app._checkForUpdates();
  assert.equal(urls.length, 2);

  // The server reaches GitHub again: the next check shows the banner.
  global.fetch = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ version: '4.31.0', latest: { version: '4.32.0', url: ZIP } }) };
  };
  t.mock.timers.tick(30 * 60 * 1000);
  await new Promise(r => setImmediate(r));
  assert.equal(urls.length, 3, 'one re-check, not one per call');
  assert.equal(banner.style.display, 'inline-flex');
  t.mock.timers.tick(30 * 60 * 1000);
  assert.equal(urls.length, 4, 'and it keeps going');
});
