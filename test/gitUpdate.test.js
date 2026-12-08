'use strict';

// Update Now on a git clone (scripts/update.js) moves it to the latest
// release's tag, but leaves a full clone whose HEAD is in no tag where it is.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');

test('a clone with commits that no release has, a fork for one, is left where it is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-git-update-'));
  // This git config instead of the machine's, so no signing or hooks of its own,
  // and no GIT_ variables from a hook that runs the tests (GIT_INDEX_FILE).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  Object.assign(env, { GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '[user]\n\tname = Haven\n\temail = haven@example.invalid\n');
  const git = (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (cwd, file, text) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, 'add', file);
    git(cwd, 'commit', '-q', '-m', file);
  };
  try {
    const upstream = path.join(dir, 'upstream');
    const clone = path.join(dir, 'clone');
    fs.mkdirSync(upstream);
    git(upstream, 'init', '-q');
    commit(upstream, 'package.json', '{ "version": "1.0.0" }');
    git(dir, 'clone', '-q', upstream, clone);
    commit(upstream, 'package.json', '{ "version": "1.1.0" }');
    git(upstream, 'tag', 'v1.1.0');
    commit(clone, 'fork.txt', 'only in the fork');
    const head = git(clone, 'rev-parse', 'HEAD');
    // The updater works on the folder above its own, so it runs from a copy in
    // the clone, told by a stand-in for GitHub that v1.1.0 is the latest release.
    for (const file of ['scripts/update.js', 'src/releaseChannel.js']) {
      fs.mkdirSync(path.join(clone, path.dirname(file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(clone, file));
    }
    const github = path.join(dir, 'github.js');
    fs.writeFileSync(github, 'global.fetch = async () => ({ ok: true, json: async () => ({ tag_name: "v1.1.0" }) });');
    const run = spawnSync(process.execPath, ['-r', github, 'scripts/update.js', 'git', '--no-restart'], { cwd: clone, env, encoding: 'utf8' });

    assert.equal(git(clone, 'rev-parse', 'HEAD'), head, run.stdout);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /Update failed: this clone has commits that no release has; update it with git/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
