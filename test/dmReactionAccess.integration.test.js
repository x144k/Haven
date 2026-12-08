'use strict';

/**
 * Reacting in a DM takes being in it. Being the admin is no key to other
 * people's conversations. A message takes up to 20 different emoji, and
 * anyone may still add one that is already there.
 *
 *   node --test test/dmReactionAccess.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert');
const { createHarness } = require('./socketServerHarness');

const h = createHarness(3427, 'dm-reaction');

test.before(() => h.start());
test.after(() => h.stop());

test('the admin cannot react in a DM they are not part of', async () => {
  const admin = await h.register('admin');
  const bob = await h.register('bob');
  const carol = await h.register('carol');
  const A = await h.connect(admin.token);
  const B = await h.connect(bob.token);
  const C = await h.connect(carol.token);

  const opened = h.next(B, 'dm-opened');
  B.emit('start-dm', { targetUserId: carol.id });
  const dm = await opened;
  assert.ok(dm && dm.code, 'the DM opened');

  const arrived = h.next(C, 'new-message', (d) => d && d.channelCode === dm.code);
  B.emit('send-message', { code: dm.code, content: 'just between us' });
  const msg = (await arrived).message;
  assert.ok(msg && msg.id, 'carol got the message');

  const leaked = h.next(B, 'reactions-updated', (d) => d && d.messageId === msg.id, 1500);
  A.emit('add-reaction', { messageId: msg.id, emoji: '👍' });
  assert.strictEqual(await leaked, null, 'the admin\'s reaction did not land');

  const own = h.next(B, 'reactions-updated', (d) => d && d.messageId === msg.id);
  C.emit('add-reaction', { messageId: msg.id, emoji: '👍' });
  const r = await own;
  assert.ok(r, 'a member can still react');
  assert.deepStrictEqual(r.reactions.map((x) => x.user_id), [carol.id], 'only carol\'s reaction is there');
});

test('a message takes 20 different reactions, and more people can join one', async () => {
  const dave = await h.register('dave');
  const erin = await h.register('erin');
  const D = await h.connect(dave.token);
  const E = await h.connect(erin.token);

  const opened = h.next(D, 'dm-opened');
  D.emit('start-dm', { targetUserId: erin.id });
  const dm = await opened;
  assert.ok(dm && dm.code, 'the DM opened');

  const arrived = h.next(E, 'new-message', (d) => d && d.channelCode === dm.code);
  D.emit('send-message', { code: dm.code, content: 'react to this' });
  const msg = (await arrived).message;
  assert.ok(msg && msg.id, 'erin got the message');

  // Digits pass for emoji, so these cost a flooder nothing.
  const emoji = Array.from({ length: 21 }, (_, i) => String(i));
  const full = h.next(D, 'reactions-updated', (d) => d && d.messageId === msg.id && d.reactions.length === 20);
  for (const e of emoji.slice(0, 20)) E.emit('add-reaction', { messageId: msg.id, emoji: e });
  assert.ok(await full, 'the first 20 landed');

  const refused = h.next(E, 'error-msg');
  const sent = h.next(D, 'reactions-updated', (d) => d && d.messageId === msg.id, 1500);
  E.emit('add-reaction', { messageId: msg.id, emoji: emoji[20] });
  assert.strictEqual(await refused, 'Messages are limited to 20 different reactions');
  assert.strictEqual(await sent, null, 'the 21st did not go out to the DM');

  const joined = h.next(E, 'reactions-updated', (d) => d && d.messageId === msg.id);
  D.emit('add-reaction', { messageId: msg.id, emoji: emoji[0] });
  const r = await joined;
  assert.deepStrictEqual([...new Set(r.reactions.map((x) => x.emoji))], emoji.slice(0, 20));
  assert.deepStrictEqual(r.reactions.filter((x) => x.emoji === emoji[0]).map((x) => x.user_id), [erin.id, dave.id]);
});
