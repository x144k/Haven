'use strict';

// The app page (src/appPage.js) is built once, and again only when app.html
// changes, instead of being read and rewritten on every page load.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createAppPage } = require('../src/appPage');

test('the page carries the version and is reused until the file changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-app-page-'));
  try {
    const file = path.join(dir, 'app.html');
    fs.writeFileSync(file, '<script src="/js/a.js?v=1.0.0"></script><link href=\'/c.css?v=old\'>');
    const appPage = createAppPage(file, '9.9.9');
    const first = appPage();
    assert.equal(first.body.toString(), '<script src="/js/a.js?v=9.9.9"></script><link href=\'/c.css?v=9.9.9\'>');
    assert.match(first.etag, /^W\/"[0-9a-f]+-[A-Za-z0-9+/]{27}"$/);
    assert.equal(appPage(), first, 'an unchanged file is not read again');

    fs.writeFileSync(file, '<script src="/js/b.js?v=1.0.0"></script> changed');
    const second = appPage();
    assert.notEqual(second, first);
    assert.match(second.body.toString(), /b\.js\?v=9\.9\.9/);
    assert.notEqual(second.etag, first.etag, 'a changed page gets a new ETag');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/app serves the cached page with its ETag', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const route = server.slice(server.indexOf("app.get('/app',"), server.indexOf("app.get('/app',") + 300);
  assert.match(route, /const page = appPage\(\);\s*res\.setHeader\('ETag', page\.etag\);\s*res\.type\('html'\)\.send\(page\.body\);/);
  assert.doesNotMatch(route, /readFileSync/, 'no read on each request');
});
