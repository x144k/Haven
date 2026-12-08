'use strict';

// The first frame of an animated avatar, border, profile banner or chat
// picture is captured to a data URL and cached per image URL. It used to be a
// PNG at the picture's full size, kept forever: with reduce motion or Lite
// mode that is every PNG, GIF and WebP scrolled past.
// Avatars must stay cached, because the member list asks for all of them again
// on every presence update, and so must the server's custom emoji, which the
// emoji picker asks for again each time it opens. A banner or chat picture
// must stay as sharp as it is shown: in the profile card, on a phone or with
// the full image size setting. These tests drive _frozenFrame and its callers,
// and the lazy loader where it hands a picture back, with a stubbed Image and
// canvas.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const sizes = new Map();
const canvases = [];
let loads = 0;
class FakeImage {
  set src(url) {
    loads++;
    const [w, h] = sizes.get(url) || [64, 64];
    this.naturalWidth = w;
    this.naturalHeight = h;
    queueMicrotask(() => this.onload());
  }
}
const bodyClasses = new Set();
const document = {
  createElement: () => {
    const c = {
      width: 0, height: 0, drawn: null,
      getContext: () => ({ drawImage: (...args) => { c.drawn = args.slice(1); } }),
      toDataURL: () => `data:image/png;base64,P${c.width}x${c.height}`,
    };
    canvases.push(c);
    return c;
  },
  documentElement: { classList: { contains: () => false } },
  body: { classList: { toggle: (c, on) => (on ? bodyClasses.add(c) : bodyClasses.delete(c)), contains: c => bodyClasses.has(c) } },
  querySelectorAll: () => [],
};
const window = { devicePixelRatio: 1 };
const stored = {};
const localStorage = { getItem: k => (k in stored ? stored[k] : null), setItem: (k, v) => { stored[k] = String(v); } };
const context = vm.createContext({ module: { exports: {} }, Image: FakeImage, document, window, localStorage });
const load = (name) => {
  const file = path.join(__dirname, '..', 'public', 'js', 'modules', name);
  vm.runInContext(fs.readFileSync(file, 'utf8').replace(/^﻿/, '').replace(/^export default/m, 'module.exports ='), context, { filename: file });
  return context.module.exports;
};
const modules = Object.assign({}, load('app-appearance.js'), load('app-media.js'));
const app = () => Object.create(modules);
const settle = () => new Promise(resolve => setImmediate(resolve));

// An <img> as laid out: its picture's own size and the box it fills, in css px.
// It is not a custom emoji.
const shown = (url, [clientWidth, clientHeight]) => {
  const [naturalWidth, naturalHeight] = sizes.get(url) || [64, 64];
  return { naturalWidth, naturalHeight, clientWidth, clientHeight, matches: () => false };
};

test('a big avatar is drawn at most 512px but keeps its own size for layout', async () => {
  window.devicePixelRatio = 3;
  sizes.set('/uploads/big.png', [4000, 3000]);
  const frame = await app()._frozenFrame('/uploads/big.png', shown('/uploads/big.png', [72, 72]));
  const c = canvases.at(-1);
  assert.deepEqual([c.width, c.height], [512, 384]);
  assert.deepEqual(c.drawn, [0, 0, 512, 384]);
  assert.match(frame, /^data:image\/svg\+xml,/);
  const svg = decodeURIComponent(frame);
  assert.match(svg, /^data:image\/svg\+xml,<svg [^>]*width='4000' height='3000' viewBox='0 0 4000 3000'>/);
  assert.match(svg, /<image href='data:image\/png;base64,P512x384' width='4000' height='3000' preserveAspectRatio='none'\/><\/svg>$/);
});

test('a small picture keeps its own pixels and a plain PNG', async () => {
  window.devicePixelRatio = 1;
  sizes.set('/uploads/emoji.gif', [128, 96]);
  const frame = await app()._frozenFrame('/uploads/emoji.gif');
  const c = canvases.at(-1);
  assert.deepEqual([c.width, c.height], [128, 96]);
  assert.equal(frame, 'data:image/png;base64,P128x96');
});

test('a profile banner is drawn as wide as the card shows it, even before it loads', async () => {
  window.devicePixelRatio = 3;
  sizes.set('/uploads/banner.webp', [1500, 600]);
  // As _setProfileBannerImage makes it, with the owner's animation turned off.
  // The banner fills the 20rem card inside its 1px border and is 8rem high.
  const banner = {
    dataset: { animate: 'disabled' }, src: '/uploads/banner.webp',
    naturalWidth: 0, naturalHeight: 0, clientWidth: 318, clientHeight: 128,
    getAttribute: k => (k === 'src' ? banner.src : null), closest: () => null,
  };
  const a = app();
  a._freezePfpImg(banner);
  await settle();
  const c = canvases.at(-1);
  assert.deepEqual([c.width, c.height], [954, 382]);
  assert.match(decodeURIComponent(banner.src), /width='1500' height='600'.*P954x382/);
  assert.equal(a._frozenFrames.has('/uploads/banner.webp'), true, 'kept with the avatars');
  assert.equal(a._frozenChatFrames.size, 0);
});

test('a chat picture is drawn as big as a phone shows it, not 512px', async () => {
  window.devicePixelRatio = 3;
  sizes.set('/uploads/shot.png', [4000, 3000]);
  const frame = await app()._frozenFrame('/uploads/shot.png', shown('/uploads/shot.png', [280, 210]), true);
  const c = canvases.at(-1);
  assert.deepEqual([c.width, c.height], [840, 630]);
  assert.match(decodeURIComponent(frame), /width='4000' height='3000'.*P840x630/);
});

test('a chat picture cropped by a grid tile is drawn at the scale that fills the tile', async () => {
  window.devicePixelRatio = 2;
  sizes.set('/uploads/wide.png', [2000, 1000]);
  await app()._frozenFrame('/uploads/wide.png', shown('/uploads/wide.png', [200, 300]), true);
  const c = canvases.at(-1);
  assert.deepEqual([c.width, c.height], [1200, 600]);
});

test('a chat picture is frozen once it has loaded, at the size it is shown', async () => {
  window.devicePixelRatio = 3;
  stored.haven_animate_chat = 'never';
  sizes.set('/uploads/remote.gif', [4000, 3000]);
  // Rendered with its src set (a markdown or auto-linked picture), not loaded yet.
  const pic = {
    dataset: {}, src: '/uploads/remote.gif', complete: false,
    naturalWidth: 0, naturalHeight: 0, clientWidth: 0, clientHeight: 0,
    getAttribute: k => (k === 'src' ? pic.src : null), matches: () => false,
  };
  const a = app();
  const before = loads;
  a._freezeChatImg(pic);
  assert.equal(pic.dataset.chatAnimDone, undefined, 'left for the load listener');
  assert.equal(loads, before);
  Object.assign(pic, { complete: true, naturalWidth: 4000, naturalHeight: 3000, clientWidth: 280, clientHeight: 210 });
  a._freezeChatImg(pic);
  await settle();
  assert.equal(pic.dataset.chatAnimDone, '1');
  assert.deepEqual([canvases.at(-1).width, canvases.at(-1).height], [840, 630]);
  assert.match(decodeURIComponent(pic.src), /P840x630/);
  delete stored.haven_animate_chat;
});

test('a chat picture already loaded when it is inserted is frozen again after the lazy loader blanks it', async () => {
  window.devicePixelRatio = 1;
  stored.haven_animate_chat = 'never';
  sizes.set('/uploads/cached.gif', [400, 300]);
  const listeners = {};
  document.addEventListener = (type, fn) => { listeners[type] = fn; };
  // A markdown picture rendered with its src set, which the browser already
  // holds (a message drawn again), so it is complete as it is inserted.
  const pic = {
    dataset: {}, src: '/uploads/cached.gif', complete: true, isConnected: true,
    naturalWidth: 400, naturalHeight: 300, clientWidth: 400, clientHeight: 300,
    getAttribute: k => (k === 'src' ? pic.src : null),
    matches: sel => sel.includes('.chat-image') && !(sel.includes(':not([data-chat-anim-done])') && pic.dataset.chatAnimDone),
    closest: () => null, classList: { contains: () => false },
  };
  const a = app();
  Object.assign(a, {
    _lazyMedia: { byImg: new WeakMap(), growing: new Set(), inFlight: 0 },
    _lazyScrollerOf: () => null,
    _lazyObserversFor: () => ({ near: { observe() {} }, far: { observe() {} } }),
    _lazyPump() {},
  });
  a._setupChatAnimHover();
  // The freeze observer sees it first, then the lazy loader blanks it.
  a._freezeChatImg(pic);
  a._lazyAdopt(pic);
  await settle();
  assert.equal(pic.src, a._lazyBlank(), 'no frame on the blank');
  // Near the viewport it loads again: the capturing load listener, then onload.
  a._lazyLoad(pic);
  listeners.load({ target: pic });
  pic.onload();
  await settle();
  assert.equal(pic.dataset.chatAnimatedSrc, '/uploads/cached.gif');
  assert.equal(pic.src, 'data:image/png;base64,P400x300', 'frozen, not playing');
  delete document.addEventListener;
  delete stored.haven_animate_chat;
});

test('a chat picture shown bigger later is drawn again; a smaller one reuses the frame', async () => {
  window.devicePixelRatio = 1;
  const a = app();
  sizes.set('/uploads/grow.png', [2000, 1500]);
  await a._frozenFrame('/uploads/grow.png', shown('/uploads/grow.png', [180, 135]), true);
  assert.deepEqual([canvases.at(-1).width, canvases.at(-1).height], [512, 384]);
  const big = a._frozenFrame('/uploads/grow.png', shown('/uploads/grow.png', [900, 675]), true);
  await big;
  assert.deepEqual([canvases.at(-1).width, canvases.at(-1).height], [900, 675]);
  assert.equal(a._frozenFrame('/uploads/grow.png', shown('/uploads/grow.png', [180, 135]), true), big);
  // A picture already drawn at its own size has no bigger frame to draw.
  sizes.set('/uploads/small.gif', [300, 200]);
  await a._frozenFrame('/uploads/small.gif', shown('/uploads/small.gif', [150, 100]), true);
  const before = loads;
  window.devicePixelRatio = 2;
  a._frozenFrame('/uploads/small.gif', shown('/uploads/small.gif', [300, 200]), true);
  assert.equal(loads, before);
});

test('switching to the full image size draws frozen chat pictures again at their new size', async () => {
  window.devicePixelRatio = 1;
  stored.haven_animate_chat = 'never';
  sizes.set('/uploads/full.gif', [2000, 1500]);
  const pic = {
    dataset: { chatAnimDone: '1', chatAnimatedSrc: '/uploads/full.gif' }, src: '',
    naturalWidth: 2000, naturalHeight: 1500,
    get clientWidth() { return bodyClasses.has('image-mode-full') ? 900 : 300; },
    get clientHeight() { return this.clientWidth * 3 / 4; },
    getAttribute: k => (k === 'src' ? pic.src : null), matches: () => false,
  };
  document.querySelectorAll = sel => (sel.includes('[data-chat-animated-src]') ? [pic] : []);
  const a = app();
  pic.src = await a._frozenFrame('/uploads/full.gif', pic, true);
  assert.match(decodeURIComponent(pic.src), /P512x384/);
  a._applyImageMode('full');
  await settle();
  assert.deepEqual([canvases.at(-1).width, canvases.at(-1).height], [900, 675]);
  assert.match(decodeURIComponent(pic.src), /P900x675/);
  document.querySelectorAll = () => [];
  bodyClasses.clear();
  delete stored.haven_animate_chat;
});

test('only the 200 newest chat pictures are kept, and they still dedupe', () => {
  window.devicePixelRatio = 1;
  const a = app();
  const img = shown('', [64, 64]);
  const first = a._frozenFrame('/uploads/0.gif', img, true);
  assert.equal(a._frozenFrame('/uploads/0.gif', img, true), first, 'same URL, same capture');
  for (let i = 1; i <= 200; i++) a._frozenFrame(`/uploads/${i}.gif`, img, true);
  assert.equal(a._frozenChatFrames.size, 200);
  assert.equal(a._frozenChatFrames.has('/uploads/0.gif'), false, 'the oldest is dropped');
  assert.equal(a._frozenChatFrames.has('/uploads/200.gif'), true);
});

test('avatars stay cached past 200 and chat pictures do not push them out', () => {
  window.devicePixelRatio = 1;
  const a = app();
  const avatar = shown('', [40, 40]);
  for (let i = 0; i < 600; i++) a._frozenFrame(`/uploads/avatar-${i}.png`, avatar);
  const before = loads;
  for (let i = 0; i < 600; i++) a._frozenFrame(`/uploads/avatar-${i}.png`, avatar);
  assert.equal(loads, before, 'a second roster redraw captures nothing again');
  const img = shown('', [64, 64]);
  for (let i = 0; i < 201; i++) a._frozenFrame(`/uploads/chat-${i}.gif`, img, true);
  assert.equal(a._frozenFrames.size, 600);
  assert.equal(a._frozenFrames.has('/uploads/avatar-0.png'), true);
  assert.equal(a._frozenChatFrames.size, 200);
  assert.equal(a._frozenChatFrames.has('/uploads/chat-0.gif'), false);
});

test('the server\'s custom emoji stay cached past 200 and chat pictures stay capped', async () => {
  window.devicePixelRatio = 1;
  stored.haven_animate_chat = 'never';
  const a = app();
  const emoji = (src) => {
    const img = {
      dataset: {}, src, complete: true, naturalWidth: 64, naturalHeight: 64, clientWidth: 24, clientHeight: 24,
      getAttribute: k => (k === 'src' ? img.src : null), matches: sel => sel === '.custom-emoji',
    };
    return img;
  };
  // The emoji picker draws every custom emoji again each time it opens.
  const openPicker = () => { for (let i = 0; i < 250; i++) a._freezeChatImg(emoji(`/uploads/emoji-${i}.gif`)); };
  openPicker();
  await settle();
  const before = loads;
  openPicker();
  assert.equal(loads, before, 'a second open captures none of them again');
  assert.equal(a._frozenFrames.size, 250);
  // A Discord emote's address carries the media token: it is capped with the
  // chat pictures, which still keep only the 200 newest.
  const emote = emoji('/api/ferry/emote/123456789012345678.gif?mt=t');
  a._freezeChatImg(emote);
  assert.equal(a._frozenChatFrames.has(emote.src), true);
  const img = shown('', [64, 64]);
  for (let i = 0; i < 200; i++) a._frozenFrame(`/uploads/pic-${i}.gif`, img, true);
  assert.equal(a._frozenChatFrames.size, 200);
  assert.equal(a._frozenChatFrames.has(emote.src), false, 'the oldest is dropped');
  assert.equal(a._frozenFrames.size, 250);
  delete stored.haven_animate_chat;
});
