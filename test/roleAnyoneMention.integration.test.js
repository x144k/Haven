'use strict';

/**
 * "Allow anyone to @mention this role" over the real socket paths: an admin
 * opens a role, a member without mention_everyone then pings it from a
 * message, a thread reply, a poll and a scheduled message, and @everyone,
 * @here and closed roles stay defused for them. A role manager changes the
 * switch only while holding Mention @everyone.
 *
 *   node --test test/roleAnyoneMention.integration.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');

const h = createHarness(3741, 'role-anyone-mention');

test.before(() => h.start());
test.after(() => h.stop());

const readDb = (sql, ...args) => {
  const db = new Database(path.join(h.dataDir, 'haven.db'), { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).get(...args); } finally { db.close(); }
};
const ZW = '\u200B';

test('members ping open roles from a message, a thread reply, a poll and a scheduled message, and only open ones', async () => {
  const admin = await h.register('admin');
  const alice = await h.register('alice');
  const bob = await h.register('bob');
  const carol = await h.register('carol');
  const A = await h.connect(admin.token);

  const valorant = (await h.ask(A, 'create-role', { name: 'Valorant', level: 1, permissions: [] })).roleId;
  const mods = (await h.ask(A, 'create-role', { name: 'Mods', level: 1, permissions: [] })).roleId;
  const helpers = (await h.ask(A, 'create-role', { name: 'Helpers', level: 50, permissions: ['manage_roles'] })).roleId;
  assert.ok(valorant && mods && helpers);
  assert.ok((await h.ask(A, 'assign-role', { userId: bob.id, roleId: valorant })).success);
  assert.ok((await h.ask(A, 'assign-role', { userId: carol.id, roleId: helpers })).success);

  const list = h.next(A, 'channels-list', (c) => Array.isArray(c) && c.some((x) => x.name === 'lfg'));
  A.emit('create-channel', { name: 'lfg' });
  const code = (await list).find((c) => c.name === 'lfg').code;
  const L = await h.connect(alice.token);
  L.emit('join-channel', { code });
  await wait(300);

  const send = async (content) => {
    const got = h.next(L, 'new-message', (d) => d && d.channelCode === code);
    L.emit('send-message', { code, content });
    return (await got).message;
  };

  // Closed, as every role starts: the ping is defused, as before.
  assert.equal(readDb('SELECT anyone_can_mention AS v FROM roles WHERE id = ?', valorant).v, 0);
  assert.equal((await send('@Valorant anyone on?')).content, `@${ZW}Valorant anyone on?`);

  // The admin opens it; the role list says so.
  assert.ok((await h.ask(A, 'update-role', { roleId: valorant, anyoneCanMention: true })).success);
  const roles = (await h.ask(L, 'get-roles', {})).roles;
  assert.equal(roles.find((r) => r.id === valorant).anyone_can_mention, 1);
  assert.equal(roles.find((r) => r.id === mods).anyone_can_mention, 0);
  const log = (await h.ask(A, 'get-audit-log', { action: 'role_update' })).rows[0];
  assert.deepEqual(JSON.parse(log.details), { anyoneCanMention: true });

  // send-message
  const sent = await send('@Valorant anyone on? @Mods @everyone @here');
  assert.equal(sent.content, `@Valorant anyone on? @${ZW}Mods @${ZW}everyone @${ZW}here`);
  assert.equal(readDb('SELECT content FROM messages WHERE id = ?', sent.id).content, sent.content);

  // A thread reply (pingSafe).
  L.emit('send-thread-message', { parentId: sent.id, content: '@Valorant and @Mods' });
  await wait(400);
  assert.equal(readDb('SELECT content FROM messages WHERE thread_id = ? ORDER BY id DESC LIMIT 1', sent.id).content, `@Valorant and @${ZW}Mods`);

  // A poll's question and answers (pingSafe), in the channel on screen.
  L.emit('enter-channel', { code });
  await wait(200);
  const poll = h.next(L, 'new-message', (d) => d && d.channelCode === code && d.message && d.message.poll);
  L.emit('create-poll', { question: '@Valorant or @Mods tonight?', options: ['@Valorant', '@Mods'] });
  const posted = await poll;
  assert.ok(posted, 'the poll was posted');
  const { question, options } = posted.message.poll;
  assert.equal(question, `@Valorant or @${ZW}Mods tonight?`);
  assert.deepEqual(options, ['@Valorant', `@${ZW}Mods`]);

  // A scheduled message, checked when it is queued (pingSafe).
  const queued = await h.ask(L, 'schedule-message', { code, content: '@Valorant @here at nine', sendAt: new Date(Date.now() + 3600000).toISOString() });
  assert.ok(queued.success, JSON.stringify(queued));
  assert.equal(queued.items.find((i) => i.id === queued.id).content, `@Valorant @${ZW}here at nine`);

  // A role manager without Mention @everyone cannot close it again...
  const C = await h.connect(carol.token);
  assert.ok((await h.ask(C, 'update-role', { roleId: valorant, anyoneCanMention: false })).success);
  assert.equal(readDb('SELECT anyone_can_mention AS v FROM roles WHERE id = ?', valorant).v, 1);
  // ...until they hold it.
  assert.ok((await h.ask(A, 'update-role', { roleId: helpers, permissions: ['manage_roles', 'mention_everyone'] })).success);
  assert.ok((await h.ask(C, 'update-role', { roleId: valorant, anyoneCanMention: false })).success);
  assert.equal(readDb('SELECT anyone_can_mention AS v FROM roles WHERE id = ?', valorant).v, 0);
  assert.equal((await send('@Valorant again?')).content, `@${ZW}Valorant again?`, 'closed again');
});
