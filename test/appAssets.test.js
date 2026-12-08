'use strict';

// /app links its scripts and styles under /v/<id>/ (src/appAssets.js), with
// an id that changes whenever a file in public/js or public/css does, so a
// browser can keep them for good instead of revalidating over 180 files on
// every load. Requests go straight into the HTTP server, with no port.
//
//   node --test test/appAssets.test.js

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Duplex } = require('node:stream');
const express = require('express');
const { createAppAssets } = require('../src/appAssets');

const PUBLIC = path.join(__dirname, '..', 'public');
const FOREVER = 'public, max-age=31536000, immutable';

function appWith(assets, dir) {
  const app = express();
  app.use('/v/:id', assets.serve);
  app.use(express.static(dir, { dotfiles: 'deny', maxAge: 0 }));
  app.use((req, res) => res.status(404).json({ error: 'Not found' }));
  return app;
}

function get(app, url) {
  return new Promise((resolve) => {
    const out = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) { out.push(chunk); cb(); },
      final(cb) {
        cb();
        const raw = Buffer.concat(out).toString('utf8');
        const split = raw.indexOf('\r\n\r\n');
        const [statusLine, ...lines] = raw.slice(0, split).split('\r\n');
        const headers = {};
        for (const line of lines) {
          const i = line.indexOf(':');
          headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
        }
        resolve({ status: Number(statusLine.split(' ')[1]), headers, body: raw.slice(split + 4) });
      },
    });
    http.createServer(app).emit('connection', socket);
    socket.push(`GET ${url} HTTP/1.1\r\nHost: haven.test\r\nConnection: close\r\n\r\n`);
  });
}

function idIn(html) {
  return html.match(/src="\/v\/([0-9a-f]{12})\/js\/app\.js/)[1];
}

test('the app page links every script and stylesheet under the current id', async () => {
  const assets = createAppAssets(PUBLIC);
  const page = assets.stampPage(fs.readFileSync(path.join(PUBLIC, 'app.html'), 'utf8'));
  const id = idIn(page);
  assert.doesNotMatch(page, /src="\/js\//);
  assert.doesNotMatch(page, /href="\/css\//);
  assert.match(page, new RegExp(`href="/v/${id}/css/style\\.css`));
  assert.match(page, /<script src="\/socket\.io\/socket\.io\.min\.js"><\/script>/);

  // style.css names its 33 parts by absolute /css/ URLs; under the prefix
  // they must point there too, or each would be revalidated as before.
  const res = await get(appWith(assets, PUBLIC), `/v/${id}/css/style.css`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['cache-control'], FOREVER);
  assert.doesNotMatch(res.body, /url\(['"]?\/css\//);
  assert.ok(res.body.split(`url('/v/${id}/css/`).length > 30);
});

test('files under the current id are kept for good, and an edit moves them to a new one', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-app-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'js', 'modules'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'css'));
  fs.mkdirSync(path.join(dir, 'img'));
  fs.writeFileSync(path.join(dir, 'js', 'app.js'), "import { a } from './modules/a.js?v=1';\n");
  fs.writeFileSync(path.join(dir, 'js', 'modules', 'a.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'css', 'style.css'), "@import url('/css/part.css?v=1');\n");
  fs.writeFileSync(path.join(dir, 'css', 'part.css'), 'body { color: red; }\n');
  fs.writeFileSync(path.join(dir, 'img', 'x.svg'), '<svg/>');
  const html = '<link rel="stylesheet" href="/css/style.css?v=1"><script type="module" src="/js/app.js?v=1"></script>';

  const assets = createAppAssets(dir);
  const app = appWith(assets, dir);
  const id = idIn(assets.stampPage(html));

  const mod = await get(app, `/v/${id}/js/modules/a.js?v=1`);
  assert.equal(mod.status, 200);
  assert.equal(mod.headers['cache-control'], FOREVER);
  assert.equal(mod.body, 'export const a = 1;\n');
  const style = await get(app, `/v/${id}/css/style.css?v=1`);
  assert.equal(style.headers['cache-control'], FOREVER);
  assert.equal(style.body, `@import url('/v/${id}/css/part.css?v=1');\n`);
  // Only what the id covers is served under it.
  assert.equal((await get(app, `/v/${id}/img/x.svg`)).status, 404);
  // The plain paths keep revalidating.
  assert.equal((await get(app, '/js/app.js')).headers['cache-control'], 'public, max-age=0');

  // A changed module, here only its mtime, gives the next page a new id. A
  // page still holding the old one gets the files revalidated, not kept.
  fs.utimesSync(path.join(dir, 'js', 'modules', 'a.js'), 1e9, 1e9);
  const next = idIn(assets.stampPage(html));
  assert.notEqual(next, id);
  assert.equal((await get(app, `/v/${next}/js/app.js`)).headers['cache-control'], FOREVER);
  const stale = await get(app, `/v/${id}/js/modules/a.js`);
  assert.equal(stale.status, 200);
  assert.equal(stale.headers['cache-control'], 'public, max-age=0');
  assert.equal((await get(app, `/v/${id}/css/style.css`)).body, "@import url('/css/part.css?v=1');\n");
});

test('a file that vanishes mid-walk sends the page unprefixed instead of failing it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-app-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'js'));
  fs.mkdirSync(path.join(dir, 'css'));
  fs.writeFileSync(path.join(dir, 'js', 'app.js'), 'export {};\n');
  fs.writeFileSync(path.join(dir, 'css', 'style.css'), 'body {}\n');
  const html = '<script type="module" src="/js/app.js?v=1"></script>';

  const assets = createAppAssets(dir);
  const app = appWith(assets, dir);
  const id = idIn(assets.stampPage(html));

  // Stat fails here as it does on a file an update removed after the listing.
  fs.symlinkSync('gone.js', path.join(dir, 'js', 'link.js'));
  assert.equal(assets.stampPage(html), html);
  // The id an earlier page holds is no longer kept for good either.
  assert.equal((await get(app, `/v/${id}/js/app.js`)).headers['cache-control'], 'public, max-age=0');
});

test('server.js mounts the handler and stamps the app page with it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /app\.use\('\/v\/:id', appAssets\.serve\)/);
  assert.match(src, /app\.get\(\['\/app', '\/app\.html'\],[\s\S]*?appAssets\.stampPage\(html\)[\s\S]*?\n\}\);/);
  assert.ok(src.indexOf("app.use('/v/:id'") < src.indexOf("app.get(['/app'"));
});

test('/app.html, the address Copy link shares, gets the stamped page too', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const route = src.indexOf("app.get(['/app', '/app.html'],");
  assert.ok(route > 0);
  // Behind the static files it would never run for /app.html: they would
  // send public/app.html as it is on disk, linking each file at its plain
  // path, so the browser would fetch and keep a second copy of each.
  assert.ok(route < src.indexOf("app.use(express.static(path.join(__dirname, 'public')"));
});
