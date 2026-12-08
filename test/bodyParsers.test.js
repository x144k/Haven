'use strict';

// A request body is read by the first JSON or form parser that runs, and
// every later parser lets it through. server.js put a 128kb parser in front
// of every route, so a route's own limit never applied: the 4kb, 8kb and
// 16kb limits let 128kb through, and the import's 1mb limit stopped at
// 128kb. The global limit is 16kb again, and the routes that take more get
// their parser ahead of it.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { Socket } = require('node:net');
const path = require('node:path');
const test = require('node:test');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

// Run the body parsing section of server.js as it stands.
const SERVER = read('server.js');
const start = SERVER.indexOf('// ── Body Parsing with size limits');
const end = SERVER.indexOf("require('./src/db/postgres/http')", start);
const installServerParsers = new Function('app', 'express', 'require', SERVER.slice(start, end));
const rootRequire = (p) => require(p.startsWith('.') ? path.join(ROOT, p) : p);

function buildApp() {
  const app = express();
  installServerParsers(app, express, rootRequire);
  const echo = (req, res) => res.json({ size: JSON.stringify(req.body).length });
  // Each route takes its parser the way the real one does.
  app.post('/api/moderation/kick', express.json({ limit: '16kb' }), echo);
  app.post('/api/automod/claim-warn', express.json({ limit: '4kb' }), echo);
  const auth = express.Router();
  auth.put('/user-servers', express.json({ limit: '96kb' }), echo);
  app.use('/api/auth', auth);
  app.post('/api/import/discord/fetch', express.json({ limit: '1mb' }), echo);
  app.post('/api/import/discord/execute', express.json({ limit: '1mb' }), echo);
  app.post('/api/webhooks/:token', (req, res) => {
    let streamed = 0;
    req.on('data', (c) => { streamed += c.length; });
    req.on('end', () => res.json({ streamed }));
  });
  app.post('/connect/steam/go', express.urlencoded({ extended: false, limit: '4kb' }), echo);
  app.use((err, req, res, _next) => res.status(err.status || 500).json({ error: err.type }));
  return app;
}

function send(app, method, url, body, type = 'application/json') {
  return new Promise((resolve) => {
    const req = new http.IncomingMessage(new Socket());
    req.method = method;
    req.url = url;
    const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    req.headers = { 'content-type': type, 'content-length': String(buf.length) };
    req.push(buf);
    req.push(null);
    const res = new http.ServerResponse(req);
    let out = '';
    res.write = (c) => { out += c; return true; };
    res.end = function (c) { if (c) out += c; resolve({ status: this.statusCode, body: JSON.parse(out || '{}') }); return this; };
    app(req, res);
  });
}

const kb = (n) => ({ s: 'x'.repeat(n * 1024) });

test('server.js has a body parsing section to run', () => {
  assert.ok(start >= 0 && end > start);
});

test('a route with no bigger limit refuses a body over 16kb', async () => {
  const app = buildApp();
  assert.equal((await send(app, 'POST', '/api/moderation/kick', kb(2))).status, 200);
  assert.equal((await send(app, 'POST', '/api/moderation/kick', kb(20))).status, 413);
  assert.equal((await send(app, 'POST', '/api/automod/claim-warn', kb(20))).status, 413);
  assert.equal((await send(app, 'POST', '/connect/steam/go', 's=' + 'x'.repeat(20 * 1024), 'application/x-www-form-urlencoded')).status, 413);
});

test('the Discord import takes a body up to its own 1mb limit', async () => {
  const app = buildApp();
  const res = await send(app, 'POST', '/api/import/discord/execute', kb(200));
  assert.equal(res.status, 200);
  assert.ok(res.body.size > 200 * 1024);
  assert.equal((await send(app, 'POST', '/API/Import/Discord/Execute/', kb(200))).status, 200, 'any spelling the route answers');
  assert.equal((await send(app, 'POST', '/api/import/discord/execute', kb(1100))).status, 413);
});

test('the Discord import reads a channel list bigger than 128kb', async () => {
  const app = buildApp();
  // Shaped like the page's request, where every listed thread starts ticked.
  const channels = Array.from({ length: 1500 }, (_, i) => ({
    id: String(i).padStart(18, '1'), name: 'thread-' + i, topic: '', category: 'General',
    kind: 'thread', parentId: '111111111111111111', tags: ['help'],
  }));
  const res = await send(app, 'POST', '/api/import/discord/fetch', { guildId: '111111111111111111', guildName: 'Guild', channels });
  assert.equal(res.status, 200);
  assert.ok(res.body.size > 128 * 1024);
});

test('the saved server list is held to its own 96kb limit', async () => {
  const app = buildApp();
  assert.equal((await send(app, 'PUT', '/api/auth/user-servers', kb(60))).status, 200);
  assert.equal((await send(app, 'PUT', '/api/auth/user-servers', kb(110))).status, 413);
});

test('a webhook upload reaches its own handler unread', async () => {
  const app = buildApp();
  const body = '--b\r\nContent-Disposition: form-data; name="content"\r\n\r\n' + 'x'.repeat(30 * 1024) + '\r\n--b--\r\n';
  const res = await send(app, 'POST', '/api/webhooks/abc', body, 'multipart/form-data; boundary=b');
  assert.equal(res.status, 200);
  assert.equal(res.body.streamed, Buffer.byteLength(body));
});

test('a listed route that sets its own limit sets the same one', () => {
  const { LARGE_JSON_ROUTES } = require('../src/bodyParsers');
  const own = {
    '/api/auth/user-servers': ['src/auth.js', "router.put('/user-servers'"],
    '/api/import/discord/fetch': ['src/routes/import.js', "'/api/import/discord/fetch'"],
    '/api/import/discord/execute': ['src/routes/import.js', "'/api/import/discord/execute'"],
    '/api/webhooks/:token': ['server.js', 'const webhookJson ='],
    '/api/webhooks/:token/messages/:messageId': ['src/routes/webhookEdit.js', "app.patch('/api/webhooks/:token/messages/:messageId'"],
    '/api/automod/relay': ['src/routes/automodRelay.js', "'/api/automod/relay'"],
  };
  for (const [, route, limit] of LARGE_JSON_ROUTES) {
    if (!own[route]) continue;
    const [file, needle] = own[route];
    const line = read(file).split('\n').find((l) => l.includes(needle));
    const m = line && line.match(/express\.json\((?:\{ limit: '([^']+)' \})?\)/);
    assert.ok(m, `${route}: no parser found in ${file}`);
    assert.equal(m[1] || '100kb', limit, `${route} in ${file}`);
  }
});
