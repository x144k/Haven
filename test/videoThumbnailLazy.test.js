'use strict';

/**
 * An uploaded video's poster is drawn from a hidden helper <video> that
 * fetches the start of the file. Opening a channel used to make one for every
 * video in its history at once; now each waits until its video comes near
 * the box it scrolls in, the same distance the lazy loader uses for pictures.
 *
 *   node --test test/videoThumbnailLazy.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

function setup({ observer = true } = {}) {
  const helpers = [];
  const observers = [];
  class FakeIntersectionObserver {
    constructor(cb, options) { this.cb = cb; this.options = options; this.targets = []; this.disconnected = false; observers.push(this); }
    observe(el) { this.targets.push(el); }
    disconnect() { this.disconnected = true; }
    fire(isIntersecting) { this.cb(this.targets.map(target => ({ target, isIntersecting })), this); }
  }
  const document = {
    createElement: (tag) => {
      const el = { tag, addEventListener() {}, removeAttribute() {}, load() {} };
      if (tag === 'video') helpers.push(el);
      return el;
    },
  };
  const context = vm.createContext({
    module: { exports: {} }, console, t: (k) => k, URL, document,
    setTimeout: () => 0,
    ...(observer ? { IntersectionObserver: FakeIntersectionObserver } : {}),
  });
  const src = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-link-previews.js'), 'utf8');
  vm.runInContext(src.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-link-previews.js' });
  const scroller = { id: 'messages' };
  const app = Object.assign(Object.create(context.module.exports), {
    _liteOn: () => false,
    _lazyScrollerOf: () => scroller,
    _fallbackToDownload() {},
    _syncMusicMediaKeys() {},
  });
  const video = (name) => ({ src: `/uploads/${name}.mp4`, dataset: {}, addEventListener() {}, querySelector: () => null });
  const videos = [video('a'), video('b')];
  const container = { querySelectorAll: (sel) => (sel === '.file-video' ? videos : []) };
  return { app, container, videos, helpers, observers, scroller };
}

test('opening a channel fetches no video until it comes near the screen', () => {
  const { app, container, helpers, observers, scroller } = setup();
  app._setupVideos(container);
  assert.equal(helpers.length, 0);
  assert.equal(observers.length, 2);
  for (const io of observers) {
    assert.equal(io.options.root, scroller);
    assert.equal(io.options.rootMargin, '800px 0px');
  }

  observers[0].fire(false);
  assert.equal(helpers.length, 0);

  observers[0].fire(true);
  assert.equal(helpers.length, 1);
  assert.equal(helpers[0].src, '/uploads/a.mp4');
  assert.equal(observers[0].disconnected, true);
  assert.equal(observers[1].disconnected, false);
});

test('a second setup of the same videos adds no observers', () => {
  const { app, container, observers } = setup();
  app._setupVideos(container);
  app._setupVideos(container);
  assert.equal(observers.length, 2);
});

test('without IntersectionObserver the thumbnails start straight away', () => {
  const { app, container, helpers } = setup({ observer: false });
  app._setupVideos(container);
  assert.deepEqual(helpers.map(h => h.src), ['/uploads/a.mp4', '/uploads/b.mp4']);
});
