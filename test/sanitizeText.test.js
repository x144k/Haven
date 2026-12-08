'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { sanitizeText } = require('../src/socketHandlers/helpers');

test('sanitizeText strips closed tags and keeps the text around them', () => {
  assert.equal(sanitizeText('a<script>x</script>b'), 'ab');
  assert.equal(sanitizeText('a<SCRIPT type=x>y</ScRiPt>b'), 'ab');
  assert.equal(sanitizeText('a<iframe src=x></iframe>b<style>c{}</style>d'), 'abd');
  assert.equal(sanitizeText('a<embed src=x/>b<meta charset=x>c<link rel=x>d'), 'abcd');
  assert.equal(sanitizeText('a<form action=x><input></form>b'), 'ab');
});

test('sanitizeText keeps openers that nothing closes after the last closer', () => {
  assert.equal(sanitizeText('<script>x</script> then <script y'), ' then <script y');
  assert.equal(sanitizeText('<script <script>x</script><script z'), '<script z');
  assert.equal(sanitizeText('<embed a>b<embed c'), 'b<embed c');
  assert.equal(sanitizeText('<embed>'), '<embed>');
});

test('sanitizeText takes linear time on a run of unclosed openers', () => {
  for (const tag of ['script', 'iframe', 'object', 'embed', 'style', 'meta', 'form', 'link']) {
    const crafted = `<${tag} `.repeat(Math.floor(400000 / (tag.length + 2)));
    const started = Date.now();
    assert.equal(sanitizeText(crafted), crafted);
    assert.ok(Date.now() - started < 100, `<${tag} run took ${Date.now() - started} ms`);
  }
});

test('sanitizeText cuts at the closer when lowercasing would shift it', () => {
  // İ lowercases to two characters, so a cut taken from toLowerCase() would
  // land too far right and take in the run of openers after the closer.
  const padded = 'İ'.repeat(200000) + '</script>' + '<script '.repeat(25000);
  const started = Date.now();
  assert.equal(sanitizeText(padded), padded);
  assert.ok(Date.now() - started < 100, `İ-padded run took ${Date.now() - started} ms`);
});
