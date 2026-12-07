'use strict';

// The text of a link preview card (src/linkPreviewText.js): quotes inside a
// meta value, entities, pages that are not UTF-8, the oEmbed link, and pages
// built to stall the parse.

const assert = require('node:assert/strict');
const test = require('node:test');

const { decodeHtmlEntities, decodePage, metaValues, oembedHref, pageTitle } = require('../src/linkPreviewText');

// What fn returns, and how many milliseconds it took.
function timed(fn) {
  const started = process.hrtime.bigint();
  const value = fn();
  return [value, Number(process.hrtime.bigint() - started) / 1e6];
}

test('a quote inside a meta value does not cut the text short', () => {
  const html = `<meta property="og:title" content="Don't stop"><meta content='Say "hi" to everyone' name="description">`;
  assert.deepEqual(metaValues(html, 'og:title'), ["Don't stop"]);
  assert.deepEqual(metaValues(html, 'description'), ['Say "hi" to everyone']);
});

test('every value comes back in page order, whichever attribute is first', () => {
  const html = '<meta property="og:image" content="/one.png">\n<meta content="/two.png" property="og:image"><meta property="og:image"\n content="/three.png">';
  assert.deepEqual(metaValues(html, 'og:image'), ['/one.png', '/two.png', '/three.png']);
  assert.deepEqual(metaValues(html, 'og:video'), []);
  assert.deepEqual(metaValues('<meta property="og:imagex" content="/no.png">', 'og:image'), []);
});

test('pages built to stall the parse are read in milliseconds, not seconds', () => {
  // About 256 KB each, as much of a page as the scrape reads.
  const unclosed = '<meta content="x" '.repeat(14563) + '<meta property="og:title" content="Cats > dogs">';
  const oneLongTag = '<meta ' + 'a'.repeat(256 * 1024) + '>';
  const links = '<link href="x" '.repeat(17476) + '<link type="application/json+oembed">';

  const [title, titleMs] = timed(() => metaValues(unclosed, 'og:title'));
  assert.deepEqual(title, ['Cats > dogs']);
  assert.ok(titleMs < 500, `took ${titleMs}ms`);
  const [none, noneMs] = timed(() => metaValues(oneLongTag, 'og:title'));
  assert.deepEqual(none, []);
  assert.ok(noneMs < 500, `took ${noneMs}ms`);
  const [href, hrefMs] = timed(() => oembedHref(links));
  assert.equal(href, null);
  assert.ok(hrefMs < 500, `took ${hrefMs}ms`);
});

test('a stray quote costs only its own tag, and a > inside a value stays in', () => {
  const html = '<meta name="description" content="A 13" laptop">\n<meta property="og:title" content="Real">\n<meta property="og:image" content="/a.png">\n<p title="a > b">';
  assert.deepEqual(metaValues(html, 'og:title'), ['Real']);
  assert.deepEqual(metaValues(html, 'og:image'), ['/a.png']);
  assert.deepEqual(metaValues('<meta property="og:description" content="Price > $5">', 'og:description'), ['Price > $5']);
});

test('the oEmbed endpoint comes from its link tag, and over-long values are left out', () => {
  assert.equal(oembedHref('<link rel="alternate" href="/oembed?id=1&amp;f=json" type="application/json+oembed">'), '/oembed?id=1&f=json');
  assert.equal(oembedHref('<link rel="stylesheet" href="/site.css">'), null);
  assert.equal(oembedHref(`<link type="application/json+oembed" href="/${'a'.repeat(2000)}">`), null);
  const long = `<meta property="og:description" content="${'a'.repeat(4001)}">`;
  assert.deepEqual(metaValues(long + '<meta property="og:description" content="Short">', 'og:description'), ['Short']);
});

test('entities are decoded once, named ones and emoji included, in the title too', () => {
  assert.equal(pageTitle('<title>Tom &amp; Jerry &mdash; It&rsquo;s back &#128512;</title>'), 'Tom & Jerry \u2014 It\u2019s back \u{1F600}');
  assert.equal(decodeHtmlEntities('Party &#x1F600; &hellip;'), 'Party \u{1F600} \u2026');
  assert.equal(decodeHtmlEntities('&amp;lt; &eacute; &unknownthing; &#0; &#xD800;'), '&lt; \u00e9 &unknownthing; \ufffd \ufffd');
  assert.equal(decodeHtmlEntities('https://a.example/i.png?a=1&amp;b=2'), 'https://a.example/i.png?a=1&b=2');
  assert.equal(pageTitle('<p>no title</p>'), null);
});

test('a page is read in the encoding it declares', () => {
  const sjis = Buffer.concat([Buffer.from('<title>'), Buffer.from([0x89, 0xbf, 0x8a, 0x69]), Buffer.from('.com</title>')]);
  assert.equal(pageTitle(decodePage(sjis, 'text/html; charset=shift_jis')), '\u4fa1\u683c.com');
  const latin = Buffer.from('<html><head><meta charset="windows-1252"><title>Caf\u00e9 menu</title>', 'latin1');
  assert.equal(pageTitle(decodePage(latin, 'text/html')), 'Caf\u00e9 menu');
  assert.equal(pageTitle(decodePage(Buffer.from('<title>Caf\u00e9</title>'), 'text/html')), 'Caf\u00e9');
  assert.equal(pageTitle(decodePage(Buffer.from('<title>plain</title>'), 'text/html; charset=not-a-charset')), 'plain');
});
