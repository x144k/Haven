'use strict';

// An admin who pressed Start Tunnel without touching the provider list got
// localtunnel, whose relay connections are plain TCP (localtunnel 2.0.2,
// lib/TunnelCluster.js), so logins, tokens and message text crossed the
// internet unencrypted. Every path that picks a provider when none was chosen
// now picks cloudflared; localtunnel stays available when chosen explicitly.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-tunnel-default-'));
process.env.HAVEN_DATA_DIR = tmpData;

// Never open a real localtunnel from a test, even if the default regresses.
const ltPath = require.resolve('localtunnel');
const fakeLt = new Module(ltPath);
fakeLt.filename = ltPath;
fakeLt.loaded = true;
fakeLt.exports = async () => { throw new Error('localtunnel was started'); };
require.cache[ltPath] = fakeLt;

const tunnel = require('../src/tunnel');

test('startTunnel with no provider runs cloudflared', { skip: process.platform === 'win32' && 'the stand-in binary is a shell script' }, async (t) => {
  // A stand-in cloudflared in <data>/bin that prints a quick-tunnel URL. PATH
  // points at an empty folder so a real cloudflared is never found or fetched.
  fs.mkdirSync(tunnel.BIN_DIR, { recursive: true });
  fs.writeFileSync(path.join(tunnel.BIN_DIR, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
    '#!/bin/sh\necho "INF |  https://haven-test.trycloudflare.com  |" >&2\nexec /bin/sleep 30\n', { mode: 0o755 });
  const savedPath = process.env.PATH;
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-empty-path-'));
  t.after(async () => { await tunnel.stopTunnel(); process.env.PATH = savedPath; });
  const st = await tunnel.startTunnel(0);
  assert.equal(st.provider, 'cloudflared');
  assert.equal(st.error, null);
  assert.equal(st.url, 'https://haven-test.trycloudflare.com');
});

test('the tunnel sync route falls back to cloudflared', () => {
  const fallback = read('server.js').match(/const provider = req\.body\.provider \|\| '([^']+)';/);
  assert.ok(fallback, '/api/tunnel/sync picks a provider when the body has none');
  assert.equal(fallback[1], 'cloudflared');
});

test('the admin panel lists cloudflared first, so an untouched list sends it', () => {
  const select = read('public/app.html').match(/<select id="tunnel-provider-select">([\s\S]*?)<\/select>/);
  assert.ok(select, 'tunnel provider list exists');
  const values = [...select[1].matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(values, ['cloudflared', 'localtunnel']);
});

test('the client asks for cloudflared when the provider list is missing', async () => {
  const sent = [];
  const context = vm.createContext({
    module: { exports: {} },
    console,
    t: key => key,
    document: { getElementById: () => null },
    fetch: async (url, opts) => { sent.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; },
  });
  vm.runInContext(read('public/js/modules/app-context.js').replace(/^export default/m, 'module.exports ='), context, { filename: 'app-context.js' });
  const app = Object.assign(Object.create(null), context.module.exports, { token: 'x', _updateTunnelStatusUI() {} });
  await app._syncTunnelState(true);
  assert.deepEqual(sent, [{ enabled: true, provider: 'cloudflared' }]);
});
