'use strict';

// Bot and webhook hardening end to end: banned or timed-out creators, creator
// permissions for moderation bots and pings, own-message deletes, avatar URLs,
// high scores, invite links and the Discord emote cache.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');
const Database = require('better-sqlite3');
const { io } = require('socket.io-client');

async function availablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function waitForServer(url, child, output) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited early:\n${output()}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not become ready:\n${output()}`);
}

test('bot and webhook hardening', async t => {
  const root = path.resolve(__dirname, '..');
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haven-bot-hardening-'));
  const tokens = { a: 'a'.repeat(64), b: 'b'.repeat(64), memberMod: 'c'.repeat(64), banned: 'd'.repeat(64), adminMod: 'e'.repeat(64), quiet: 'f'.repeat(64) };
  const port = await availablePort();
  // A stand-in push relay, to see which phones a bot's post reaches.
  const relayed = [];
  const relay = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { relayed.push(JSON.parse(body)); } catch { relayed.push({}); }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: 1, failure: 0, failedTokens: [] }));
    });
  });
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
  t.after(() => { relay.close(); relay.closeAllConnections(); });
  const env = {
    ...process.env,
    HAVEN_DATA_DIR: dataDir,
    FORCE_HTTP: 'true',
    HOST: '127.0.0.1',
    JWT_SECRET: 'b'.repeat(64),
    PORT: String(port),
    FCM_RELAY_URL: `http://127.0.0.1:${relay.address().port}/push`,
    FCM_PUSH_KEY: 'bot-hardening-test'
  };

  const seed = spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    const path = require('path');
    const jwt = require('jsonwebtoken');
    const { initDatabase } = require('./src/database');
    const db = initDatabase();
    const addUser = (name, admin) => Number(db.prepare("INSERT INTO users (username, password_hash, display_name, is_admin) VALUES (?, 'x', ?, ?)").run(name, name, admin ? 1 : 0).lastInsertRowid);
    const owner = addUser('owner', true);
    const member = addUser('member', false);
    const target = addUser('target', false);
    const outcast = addUser('outcast', false);
    const watcher = addUser('watcher', false);
    const quiet = addUser('quiet', false);
    db.prepare('INSERT INTO bans (user_id, banned_by, reason) VALUES (?, ?, ?)').run(outcast, owner, 'test');
    db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, datetime('now', '+1 hour'))").run(quiet, owner);
    const channel = Number(db.prepare("INSERT INTO channels (name, code, created_by, is_dm) VALUES ('Bots', 'abcd1234', ?, 0)").run(owner).lastInsertRowid);
    for (const id of [owner, member, target, outcast, watcher, quiet]) db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel, id);
    // The watcher's phone is set to notify for mentions only.
    db.prepare("INSERT INTO fcm_tokens (user_id, token, scope) VALUES (?, 'watcher-phone', 'mentions')").run(watcher);
    const addBot = (name, token, by, mod) => Number(db.prepare('INSERT INTO webhooks (channel_id, name, token, created_by, can_moderate) VALUES (?, ?, ?, ?, ?)').run(channel, name, token, by, mod).lastInsertRowid);
    addBot('Bot A', '${tokens.a}', owner, 0);
    addBot('Bot B', '${tokens.b}', owner, 0);
    addBot('Member Mod', '${tokens.memberMod}', member, 1);
    addBot('Outcast Bot', '${tokens.banned}', outcast, 0);
    addBot('Admin Mod', '${tokens.adminMod}', owner, 1);
    const quietBot = addBot('Quiet Bot', '${tokens.quiet}', quiet, 0);
    const quietMessage = Number(db.prepare("INSERT INTO messages (channel_id, content, is_webhook, webhook_username, webhook_id) VALUES (?, 'before the timeout', 1, 'Quiet Bot', ?)").run(channel, quietBot).lastInsertRowid);
    fs.writeFileSync(path.join(process.env.HAVEN_DATA_DIR, 'fixture.json'), JSON.stringify({
      member,
      target,
      quietBot,
      quietMessage,
      memberToken: jwt.sign({ id: member, username: 'member', pwv: 1 }, process.env.JWT_SECRET),
    }));
    db.close();
  `], { cwd: root, env, encoding: 'utf8' });
  assert.equal(seed.status, 0, seed.stderr || seed.stdout);
  const fixture = JSON.parse(await fs.promises.readFile(path.join(dataDir, 'fixture.json'), 'utf8'));

  let logs = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  let db = null;
  t.after(async () => {
    db?.close();
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([
      child.exitCode === null ? new Promise(resolve => child.once('exit', resolve)) : Promise.resolve(),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  await waitForServer(`${base}/api/health`, child, () => logs);
  const post = (token, body) => fetch(`${base}/api/webhooks/${token}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });

  // A banned creator's bot cannot post.
  assert.equal((await post(tokens.banned, { content: 'hi' })).status, 404);

  // Avatar URLs: https and uploads only; names lose markup characters.
  const fromA = await post(tokens.a, { content: 'from a', avatar_url: 'http://tracker.example/p.png', username: '<b>Ann\u0007</b>' });
  assert.equal(fromA.status, 200);
  const aId = (await fromA.json()).message_id;
  const fromB = await post(tokens.b, { content: 'from b', avatar_url: 'https://cdn.example/b.png' });
  const bId = (await fromB.json()).message_id;
  db = new Database(path.join(dataDir, 'haven.db'));
  const rowA = db.prepare('SELECT webhook_avatar, webhook_username, webhook_id FROM messages WHERE id = ?').get(aId);
  assert.equal(rowA.webhook_avatar, null);
  assert.equal(rowA.webhook_username, 'bAnn/b');
  assert.equal(db.prepare('SELECT webhook_avatar FROM messages WHERE id = ?').get(bId).webhook_avatar, 'https://cdn.example/b.png');

  // A bot edits its own messages, not another bot's, and not into nothing.
  const patch = (token, id, body) => fetch(`${base}/api/webhooks/${token}/messages/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.equal((await patch(tokens.a, bId, { content: 'hijacked' })).status, 403);
  assert.equal((await patch(tokens.a, aId, { content: '   ' })).status, 400);
  assert.equal((await patch(tokens.a, 999999, { content: 'x' })).status, 404);
  const edited = await patch(tokens.a, aId, { content: '  from a, edited  ' });
  assert.equal(edited.status, 200);
  assert.equal((await edited.json()).message_id, aId);
  const rowEdited = db.prepare('SELECT content, edited_at FROM messages WHERE id = ?').get(aId);
  assert.equal(rowEdited.content, 'from a, edited');
  assert.ok(rowEdited.edited_at);
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get(bId).content, 'from b');

  // A bot whose creator is in a timeout neither posts nor edits.
  const quieted = await post(tokens.quiet, { content: 'still here' });
  assert.equal(quieted.status, 403);
  assert.match((await quieted.json()).error, /in a timeout/);
  assert.equal((await post(tokens.quiet, { content: 'just you', ephemeral: true, recipient_id: fixture.target })).status, 403);
  assert.equal((await patch(tokens.quiet, fixture.quietMessage, { content: 'rewritten' })).status, 403);
  assert.deepEqual(db.prepare('SELECT content FROM messages WHERE webhook_id = ?').all(fixture.quietBot), [{ content: 'before the timeout' }]);

  // A bot without moderation deletes its own messages, not another bot's.
  const del = (token, id) => fetch(`${base}/api/webhooks/${token}/messages/${id}`, { method: 'DELETE' });
  assert.equal((await del(tokens.a, bId)).status, 403);
  assert.equal((await del(tokens.a, aId)).status, 200);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(bId));

  // A moderation bot needs its creator to hold the permission.
  const ban = token => fetch(`${base}/api/webhooks/${token}/moderation/ban`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: fixture.target })
  });
  const refused = await ban(tokens.memberMod);
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /no longer has this moderation permission/);
  assert.equal((await ban(tokens.adminMod)).status, 200);
  // The same goes for deleting other people's messages.
  assert.equal((await del(tokens.memberMod, bId)).status, 403);
  assert.equal((await fetch(`${base}/api/webhooks/${tokens.memberMod}/messages?limit=1`, { method: 'DELETE' })).status, 403);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE id = ?').get(bId));

  // @everyone, @here and @Role pings need the creator to hold mention_everyone:
  // in the text, in a file's name, and in the embed line a text-less post
  // pushes. The watcher's phone, set to mentions only, is pushed for pings.
  const pushedSince = async (from, ms) => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (relayed.slice(from).some(p => p.tokens?.includes('watcher-phone'))) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  const pings = '@everyone @here @Mod look';
  const embedPing = { embeds: [{ title: '@everyone look' }] };
  let from = relayed.length;
  const unpinged = await post(tokens.memberMod, { content: pings });
  assert.equal(unpinged.status, 200);
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get((await unpinged.json()).message_id).content, '@\u200Beveryone @\u200Bhere @\u200BMod look');
  const form = new FormData();
  form.append('file', new Blob(['hi'], { type: 'text/plain' }), '@everyone.txt');
  const filed = await fetch(`${base}/api/webhooks/${tokens.memberMod}`, { method: 'POST', body: form });
  assert.equal(filed.status, 200);
  assert.match(db.prepare('SELECT content FROM messages WHERE id = ?').get((await filed.json()).message_id).content, /^\[file:@\u200Beveryone\.txt\]/);
  assert.equal((await post(tokens.memberMod, embedPing)).status, 200);
  assert.equal(await pushedSince(from, 1500), false, 'the member\'s bot pinged the phone');
  from = relayed.length;
  const pinged = await post(tokens.a, { content: pings });
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get((await pinged.json()).message_id).content, pings);
  assert.equal(await pushedSince(from, 3000), true, 'the admin\'s bot pings the phone');
  from = relayed.length;
  assert.equal((await post(tokens.a, embedPing)).status, 200);
  assert.equal(await pushedSince(from, 3000), true, 'and pings it from an embed');
  // Edits too, stored or ephemeral: no posting "hello" and editing the
  // pings in afterwards.
  const unpingedText = '@\u200Beveryone @\u200Bhere @\u200BMod look';
  const helloId = (await (await post(tokens.memberMod, { content: 'hello' })).json()).message_id;
  assert.equal((await patch(tokens.memberMod, helloId, { content: pings })).status, 200);
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get(helloId).content, unpingedText);
  const recipient = io(base, { auth: { token: fixture.memberToken }, transports: ['websocket'], forceNew: true });
  t.after(() => recipient.close());
  await new Promise((resolve, reject) => { recipient.once('connect', resolve); recipient.once('connect_error', reject); });
  const ephemeral = await post(tokens.memberMod, { content: 'hello', ephemeral: true, recipient_id: fixture.member });
  const ephemeralId = (await ephemeral.json()).message_id;
  const retold = new Promise(resolve => {
    setTimeout(() => resolve(null), 3000);
    recipient.on('message-edited', d => { if (d.messageId === ephemeralId) resolve(d.content); });
  });
  assert.equal((await patch(tokens.memberMod, ephemeralId, { content: pings })).status, 200);
  assert.equal(await retold, unpingedText);
  assert.equal((await patch(tokens.b, bId, { content: pings })).status, 200);
  assert.equal(db.prepare('SELECT content FROM messages WHERE id = ?').get(bId).content, pings, 'the admin\'s bot edits them in');

  // High scores: safe integers under the ceiling only.
  const score = value => fetch(`${base}/api/high-scores`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${fixture.memberToken}` },
    body: `{"game":"flappy","score":${value}}`
  });
  assert.equal((await score('1e300')).status, 400);
  assert.equal((await score('9007199254740993')).status, 400);
  assert.equal((await score('"12"')).status, 400);
  assert.equal((await score('12')).status, 200);

  // Invite links redirect the same way whether or not the code exists.
  const invite = await fetch(`${base}/invite/nosuchcode`, { redirect: 'manual' });
  assert.equal(invite.status, 302);
  assert.equal(invite.headers.get('location'), '/app?invite=nosuchcode');

  // The Discord emote cache answers members only.
  assert.equal((await fetch(`${base}/api/ferry/emote/123456789012345678.png`)).status, 401);
  const asMember = await fetch(`${base}/api/ferry/emote/123456789012345678.png`, { headers: { Authorization: `Bearer ${fixture.memberToken}` } });
  assert.equal(asMember.status, 404, 'past the sign-in check; the bridge is off here');
});
