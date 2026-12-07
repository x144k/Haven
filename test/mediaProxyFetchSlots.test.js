'use strict';

// The media proxy (src/mediaProxy.js) runs only a few upstream fetches at
// once. Each can hold 20 MB of decoded body, so a member asking for many slow
// images at once could otherwise run the server out of memory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// mediaProxy loads the data folder paths: keep them away from a real server's.
process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-media-fetches-'));
const mediaProxy = require('../src/mediaProxy');

test('the media proxy runs four fetches at once and the rest wait for a slot', async t => {
  // safeGet's deadline is a timer; mocked, it cannot keep the run open.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lookups = [];
  const resolve = () => new Promise((_, reject) => lookups.push(reject));
  const settle = () => new Promise(r => setImmediate(r));
  const fetches = [1, 2, 3, 4, 5].map(i =>
    mediaProxy.fetchAndCache(`https://img${i}.test/a.png`, { resolve }).catch(err => err.message));
  await settle();
  assert.equal(lookups.length, 4);
  lookups[0](new Error('gone'));
  await settle();
  assert.equal(lookups.length, 5);
  for (const reject of lookups.slice(1)) reject(new Error('gone'));
  assert.deepEqual(await Promise.all(fetches), ['gone', 'gone', 'gone', 'gone', 'gone']);
});

test('a fetch that gets no slot within the fetch timeout gives up without starting', async t => {
  // Otherwise a burst of URLs that never answer holds up every image asked
  // for after it until the whole burst has had its turn.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lookups = [];
  const resolve = () => new Promise((_, reject) => lookups.push(reject));
  const settle = () => new Promise(r => setImmediate(r));
  const start = i =>
    mediaProxy.fetchAndCache(`https://stalled${i}.test/a.png`, { resolve }).catch(err => err.message);
  const fetches = [1, 2, 3, 4].map(start);
  t.mock.timers.tick(1000);
  fetches.push(...[5, 6, 7, 8, 9].map(start));
  await settle();
  assert.equal(lookups.length, 4);
  // The first four time out, and the next four in line take their slots.
  t.mock.timers.tick(11000);
  await settle();
  assert.equal(lookups.length, 8);
  // The ninth has waited a whole fetch timeout before the second four end.
  t.mock.timers.tick(12000);
  assert.deepEqual(await Promise.all(fetches), [...Array(8).fill('Request timed out'), 'busy']);
  assert.equal(lookups.length, 8);
  // All four slots are free again, none lost to the one that gave up and
  // none gained from it: four new fetches start and a fifth waits.
  const more = [10, 11, 12, 13, 14].map(start);
  await settle();
  assert.equal(lookups.length, 12);
  for (const reject of lookups.slice(8)) reject(new Error('gone'));
  await settle();
  assert.equal(lookups.length, 13);
  lookups[12](new Error('gone'));
  assert.deepEqual(await Promise.all(more), Array(5).fill('gone'));
});
