'use strict';

/**
 * Installing the voice relay on a Linux kernel newer than 6 (#5845). mediasoup
 * picks its prebuilt program by kernel version, and the kernel 7 one needs newer
 * system libraries than Haven's Docker image has, so a failed install tries
 * again asking for the kernel 6 one. Every try installs the versions pinned
 * in addons/voice-relay, not whatever npm resolves that day.
 *
 *   node --test test/voiceRelayAddon.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-relay-pins-'));
const SHIM = path.join(__dirname, '..', 'src', 'voiceRelay', 'kernel6Shim.js');
const PINNED = path.join(__dirname, '..', 'addons', 'voice-relay');

test('the shim makes both require and import see kernel 6', () => {
  const out = execFileSync(process.execPath, ['--require', SHIM, '--input-type=module', '-e',
    "import * as os from 'node:os'; import { createRequire } from 'node:module'; console.log(os.release(), createRequire(import.meta.url)('os').release());"],
  { encoding: 'utf8' });
  assert.equal(out.trim(), '6.0.0 6.0.0');
});

// A stand-in for npm that fails, and notes the NODE_OPTIONS it was run with,
// its arguments and the package files in the folder it was run in.
function installWith({ platform, release }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-relay-addon-'));
  const npm = path.join(dir, 'npm-cli.js');
  const log = path.join(dir, 'runs.log');
  const sawFile = path.join(dir, 'saw.json');
  fs.writeFileSync(npm, `const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(log)}, (process.env.NODE_OPTIONS || 'none') + '\\n');
    const read = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    fs.writeFileSync(${JSON.stringify(sawFile)}, JSON.stringify({ args: process.argv.slice(2), pkg: read('package.json'), lock: read('package-lock.json') }));
    console.error('npm error command failed'); process.exit(1);`);

  const code = `
    const os = require('os');
    Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
    os.release = () => ${JSON.stringify(release)};
    const addon = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'voiceRelay', 'addon.js'))});
    if (addon.loadMediasoup()) { console.log('SKIP'); process.exit(0); }
    addon.install().then((r) => console.log(JSON.stringify(r)));
  `;
  const out = execFileSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: { ...process.env, HAVEN_DATA_DIR: dir, npm_execpath: npm, NODE_OPTIONS: '' },
  }).trim();
  const runs = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  const saw = fs.existsSync(sawFile) ? JSON.parse(fs.readFileSync(sawFile, 'utf8')) : null;
  fs.rmSync(dir, { recursive: true, force: true });
  return { out, runs, saw };
}

test('a failed install on kernel 7 tries again asking for the kernel 6 build', (t) => {
  const { out, runs } = installWith({ platform: 'linux', release: '7.0.1-200.fc44.x86_64' });
  if (out === 'SKIP') return t.skip('mediasoup is installed in this checkout');
  assert.equal(runs.length, 2);
  assert.equal(runs[0], 'none');
  assert.match(runs[1], /kernel6Shim\.js/);
  assert.match(JSON.parse(out).error, /command failed/, 'the admin still hears why when both fail');
});

test('kernel 6 and other systems get one try, as before', (t) => {
  for (const system of [{ platform: 'linux', release: '6.12.0' }, { platform: 'win32', release: '10.0.26200' }]) {
    const { out, runs } = installWith(system);
    if (out === 'SKIP') return t.skip('mediasoup is installed in this checkout');
    assert.equal(runs.length, 1, system.platform);
    assert.match(JSON.parse(out).error, /command failed/);
  }
});

test('the install runs npm ci on the versions pinned in addons/voice-relay', (t) => {
  const { out, saw } = installWith({ platform: 'linux', release: '6.12.0' });
  if (out === 'SKIP') return t.skip('mediasoup is installed in this checkout');
  assert.equal(saw.args[0], 'ci', 'npm ci installs exactly what the lockfile pins, or nothing');
  assert.equal(saw.pkg, fs.readFileSync(path.join(PINNED, 'package.json'), 'utf8'));
  assert.equal(saw.lock, fs.readFileSync(path.join(PINNED, 'package-lock.json'), 'utf8'));
});

test('the add-on pins mediasoup at the version the relay is written for, with a lockfile', () => {
  const { MEDIASOUP_VERSION } = require('../src/voiceRelay/addon');
  const pkg = JSON.parse(fs.readFileSync(path.join(PINNED, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, { mediasoup: MEDIASOUP_VERSION });
  assert.equal(pkg.allowScripts[`mediasoup@${MEDIASOUP_VERSION}`], true, 'its install script fetches the media worker');
  const lock = JSON.parse(fs.readFileSync(path.join(PINNED, 'package-lock.json'), 'utf8'));
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.equal(lock.packages['node_modules/mediasoup'].version, MEDIASOUP_VERSION);
  for (const [k, v] of Object.entries(lock.packages)) if (k) assert.ok(v.integrity, `${k} has an integrity hash`);
});

test.after(() => fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true }));
