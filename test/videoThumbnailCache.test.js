'use strict';

/**
 * Each uploaded video's poster is a blob URL kept in a cache so the same file
 * is only captured once. The cache used to keep every one for the whole
 * session; now it holds the last 200 and revokes the blob URL of any it drops.
 *
 *   node --test test/videoThumbnailCache.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function setup() {
  const helpers = [];
  const revoked = [];
  let blobs = 0;
  const document = {
    createElement: (tag) => {
      if (tag === 'canvas') return { getContext: () => ({ drawImage() {} }), toBlob: (cb) => cb({}) };
      const listeners = {};
      const el = {
        tag, duration: 10, videoWidth: 640, videoHeight: 360,
        addEventListener: (type, fn) => { listeners[type] = fn; },
        removeAttribute() {}, load() {},
        fire: (type) => listeners[type]?.(),
      };
      helpers.push(el);
      return el;
    },
  };
  const URL = {
    createObjectURL: () => `blob:thumb-${++blobs}`,
    revokeObjectURL: (u) => { revoked.push(u); },
  };
  const context = vm.createContext({
    module: { exports: {} }, console, t: (k) => k, URL, document,
    setTimeout: () => 0,
  });
  const src = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-link-previews.js'), 'utf8');
  vm.runInContext(src.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-link-previews.js' });
  const app = Object.assign(Object.create(context.module.exports), { _liteOn: () => false });

  // Draw the poster for one video, running its helper through to the frame.
  const thumbnail = (name) => {
    const video = { src: `/uploads/${name}.mp4`, querySelector: () => null };
    const before = helpers.length;
    app._generateVideoThumbnail(video);
    const helper = helpers[before];
    if (helper) { helper.fire('loadedmetadata'); helper.fire('seeked'); }
    return { video, captured: !!helper };
  };
  return { thumbnail, revoked };
}

test('the poster cache keeps the last 200 videos and revokes what it drops', () => {
  const { thumbnail, revoked } = setup();
  for (let i = 0; i < 200; i++) thumbnail(`v${i}`);
  assert.deepEqual(revoked, []);

  const last = thumbnail('v200');
  assert.equal(last.video.poster, 'blob:thumb-201');
  assert.deepEqual(revoked, ['blob:thumb-1']);

  // The newest is still served from the cache, the dropped one is captured anew.
  const again = thumbnail('v200');
  assert.equal(again.captured, false);
  assert.equal(again.video.poster, 'blob:thumb-201');
  const first = thumbnail('v0');
  assert.equal(first.captured, true);
  assert.equal(first.video.poster, 'blob:thumb-202');
  assert.deepEqual(revoked, ['blob:thumb-1', 'blob:thumb-2']);
});
