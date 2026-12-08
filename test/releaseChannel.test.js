'use strict';

// Update channels (src/releaseChannel.js): version order with pre-releases,
// and which release each channel picks from GitHub's list.

const assert = require('node:assert/strict');
const test = require('node:test');
const { compareVersions, latestRelease } = require('../src/releaseChannel');

test('versions order the way semantic versioning says', () => {
  assert.equal(compareVersions('4.26.2', '4.27.0-beta.1'), -1);
  assert.equal(compareVersions('4.27.0-beta.1', '4.27.0-beta.2'), -1);
  assert.equal(compareVersions('4.27.0-beta.2', '4.27.0'), -1, 'a pre-release comes before its release');
  assert.equal(compareVersions('4.27.0-beta.10', '4.27.0-beta.9'), 1, 'numbers compare as numbers');
  assert.equal(compareVersions('v4.27.0', '4.27.0'), 0);
  assert.equal(compareVersions('4.10.0', '4.9.9'), 1);
});

test('stable takes GitHub\'s latest; early access takes the newest of all', async (t) => {
  const list = [
    { tag_name: 'v4.27.0-beta.2', prerelease: true },
    { tag_name: 'v4.27.0-beta.10', prerelease: true },
    { tag_name: 'v4.26.2', prerelease: false },
    { tag_name: 'v4.28.0-beta.1', prerelease: true, draft: true },
  ];
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  global.fetch = async (url) => ({
    ok: true,
    json: async () => (url.endsWith('/latest') ? list[2] : list),
  });
  assert.equal((await latestRelease()).tag_name, 'v4.26.2');
  assert.equal((await latestRelease({ early: true })).tag_name, 'v4.27.0-beta.10', 'drafts are skipped');
});

// bannerRelease keeps its answers in the module, so each test starts clean.
function freshReleaseChannel() {
  delete require.cache[require.resolve('../src/releaseChannel')];
  return require('../src/releaseChannel');
}

test('the update banner shares one GitHub answer per channel for three hours', async (t) => {
  const zip = 'https://github.com/ancsemi/Haven/releases/download/v4.26.2/Haven-4.26.2.zip';
  const betaPage = 'https://github.com/ancsemi/Haven/releases/tag/v4.27.0-beta.1';
  const calls = [];
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  global.fetch = async (url) => {
    calls.push(url);
    return {
      ok: true,
      json: async () => (url.endsWith('/latest')
        ? { tag_name: 'v4.26.2', html_url: 'https://github.com/ancsemi/Haven/releases/tag/v4.26.2', assets: [{ name: 'Haven-4.26.2.zip', browser_download_url: zip }] }
        : [{ tag_name: 'v4.27.0-beta.1', html_url: betaPage, assets: [] }]),
    };
  };
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { bannerRelease } = freshReleaseChannel();

  const [first, second] = await Promise.all([bannerRelease(), bannerRelease()]);
  assert.deepEqual(first, { version: '4.26.2', url: zip });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1, 'page loads share one lookup');
  assert.deepEqual(await bannerRelease({ early: true }), { version: '4.27.0-beta.1', url: betaPage }, 'no zip: the release page');
  assert.equal(calls.length, 2, 'each channel has its own answer');

  t.mock.timers.tick(3 * 60 * 60 * 1000 - 1);
  await bannerRelease();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await bannerRelease();
  assert.equal(calls.length, 3, 'asked again after three hours');
});

test('a failed banner lookup is kept for three hours, so an offline server does not retry on every page load', async (t) => {
  const page = 'https://github.com/ancsemi/Haven/releases/tag/v4.26.2';
  let calls = 0;
  let online = false;
  const realFetch = global.fetch;
  t.after(() => { global.fetch = realFetch; });
  global.fetch = async () => {
    calls++;
    if (!online) throw new Error('getaddrinfo ENOTFOUND api.github.com');
    return { ok: true, json: async () => ({ tag_name: 'v4.26.2', html_url: page, assets: [] }) };
  };
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const { bannerRelease } = freshReleaseChannel();
  assert.equal(await bannerRelease(), null);
  assert.equal(await bannerRelease(), null);
  assert.equal(calls, 1);

  // Open pages keep asking every 30 minutes, so they get the release once
  // the three hours are up and GitHub answers.
  online = true;
  t.mock.timers.tick(3 * 60 * 60 * 1000 - 1);
  assert.equal(await bannerRelease(), null);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(await bannerRelease(), { version: '4.26.2', url: page });
  assert.equal(calls, 2);
});
