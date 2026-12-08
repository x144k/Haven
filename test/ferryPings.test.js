'use strict';

// Text from Discord is checked for @everyone, @here and Haven role names
// after sanitizeText, as Haven's own messages are (editMessagePings.test.js).
// Checked before it, "@<style></style>everyone" passed, as the @ is followed
// by markup, and sanitizing then stored it as a live @everyone. Runs Ferry
// with the real sanitizeText and a stand-in for the Discord gateway that only
// hands over one guild, so no port is opened.

const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

process.env.HAVEN_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-ferrypings-'));

// The gateway connection Ferry opens when it is enabled. Messages are pushed
// into it by hand below.
let gateway = null;
class FakeSocket extends EventEmitter {
  constructor() { super(); this.readyState = FakeSocket.OPEN; gateway = this; }
  send() {}
  close() { this.readyState = FakeSocket.CLOSED; }
}
FakeSocket.CONNECTING = 0;
FakeSocket.OPEN = 1;
FakeSocket.CLOSED = 3;
const wsPath = require.resolve('ws');
require.cache[wsPath] = {
  id: wsPath, filename: wsPath, loaded: true,
  paths: Module._nodeModulePaths(path.dirname(wsPath)),
  exports: FakeSocket,
};

const Database = require('better-sqlite3');
const { sanitizeText } = require('../src/socketHandlers/helpers');
const ferry = require('../src/ferry');
const { fileKey, fileUrlsIn } = require('../src/importFiles');
const { buildHavenContent } = ferry;

const db = new Database(':memory:');
db.exec(`
  CREATE TABLE server_settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE ferry_links (id INTEGER PRIMARY KEY, webhook_id TEXT);
  CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT);
  INSERT INTO roles (name) VALUES ('Mod'), ('hunters'), ('Moderators'), ('Mod Squad');
  INSERT INTO server_settings (key, value) VALUES ('ferry_enabled', '1'), ('ferry_bot_token', 'stand-in');
`);
const setting = (key, value) => db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)').run(key, value);
ferry.initFerry({ db, sanitizeText });

// "hunters" may be mentioned by anybody on Discord and is a Haven role too,
// and so are "Mod" and "Mod Squad". The roles after them and the voice
// channel have names that could make a ping.
const GUILD_ID = '100000000000000000';
gateway.emit('message', JSON.stringify({ op: 0, t: 'GUILD_CREATE', d: {
  id: GUILD_ID, name: 'Discord side', emojis: [],
  channels: [
    { id: '555555555555555555', name: 'general chat', type: 0 },
    { id: '555555555555555556', name: 'Lounge (@everyone)', type: 2 },
  ],
  roles: [
    { id: GUILD_ID, name: '@everyone' },
    { id: '222222222222222222', name: 'hunters', mentionable: true },
    { id: '333333333333333333', name: 'Mods', mentionable: false },
    { id: '444444444444444444', name: 'Mod', mentionable: true },
    { id: '444444444444444445', name: 'Mod Squad', mentionable: true },
    { id: '666666666666666666', name: 'e', mentionable: true },
    { id: '777777777777777777', name: 'everyone', mentionable: true },
    { id: '888888888888888888', name: 'Team (@here)', mentionable: true },
    { id: '999999999999999999', name: 'Ask @', mentionable: false },
  ],
} }));

test.after(() => {
  ferry.stopFerry();
  fs.rmSync(process.env.HAVEN_DATA_DIR, { recursive: true, force: true });
});

// sanitizeText turns this into "@everyone @here @Mod look".
const HIDDEN = '@<style></style>everyone @javascript:here @onx="a"Mod look';
const SAFE = '@​everyone @​here @​Mod look';

test('markup that sanitizing removes cannot hide a ping', () => {
  assert.equal(buildHavenContent({ content: HIDDEN }), SAFE);
  // Undoing Discord's escapes can make markup too.
  assert.equal(buildHavenContent({ content: '@onx=\\"a\\"everyone look' }), '@​everyone look');
  assert.equal(
    buildHavenContent({ content: '', message_snapshots: [{ message: { content: HIDDEN } }] }),
    `> *Forwarded*\n> ${SAFE}`,
    'in a forward',
  );
  assert.equal(buildHavenContent({ content: '', embeds: [{ type: 'rich', description: HIDDEN }] }), SAFE, 'in an embed');
  assert.equal(buildHavenContent({ content: '', embeds: [{ type: 'rich', title: '@everyone we are live' }] }),
    '@​everyone we are live', 'an embed never pings');
});

test('the text is sanitized once', () => {
  // A second pass after the check would make this "@everyone".
  assert.equal(buildHavenContent({ content: '@<sty<style></style>le></style>everyone' }), '@<style></style>everyone');
});

test('pings Discord vouches for, mentions, emotes and files come through', () => {
  const msg = {
    guild_id: GUILD_ID,
    content: '<@&222222222222222222> <@&333333333333333333> <@111111111111111111> <#555555555555555555> <:wave:1178833036244652178>',
    mentions: [{ id: '111111111111111111', global_name: 'Al<style></style>ice' }],
    attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/2/cat.png' }],
  };
  setting('ferry_allow_mentions', '1');
  assert.equal(buildHavenContent(msg),
    '@hunters @​Mods @Alice #general_chat <:wave:1178833036244652178>\nhttps://cdn.discordapp.com/attachments/1/2/cat.png');
  setting('ferry_allow_mentions', '0');
  assert.match(buildHavenContent(msg), /^@​hunters /);
  assert.equal(buildHavenContent({ content: '@everyone meeting now', mention_everyone: true }), '@everyone meeting now');
});

test('a Discord name cannot ping everyone or a role', () => {
  const id = '111111111111111111';
  const named = (name, content = `<@${id}> hi`) =>
    buildHavenContent({ guild_id: GUILD_ID, content, mentions: [{ id, global_name: name }] });
  assert.equal(named('everyone'), '@​everyone hi');
  assert.equal(named('here', `<@!${id}> hi`), '@​here hi');
  assert.equal(named('Mod'), '@​Mod hi');
  // Nor together with the text typed right after the mention.
  assert.equal(named('e', `<@${id}>veryone`), '@​everyone');
  // A role ping Discord allows still pings, next to a name that looks like it.
  setting('ferry_allow_mentions', '1');
  assert.equal(named('hunters', `<@&222222222222222222> <@${id}>`), '@hunters @​hunters');
  setting('ferry_allow_mentions', '0');
});

test('a Discord role or channel name cannot ping everyone or another role', () => {
  const sent = (content) => buildHavenContent({ guild_id: GUILD_ID, content });
  setting('ferry_allow_mentions', '1');
  // An allowed role ping pings that role, also when another Haven role's
  // name starts its own. Text typed right after it cannot make it ping
  // anything else, and a letter there makes a longer name, which pings no
  // one.
  assert.equal(sent('<@&444444444444444444>, hi'), '@Mod, hi');
  assert.equal(sent('<@&444444444444444445> hi'), '@Mod Squad hi');
  assert.equal(sent('<@&666666666666666666>veryone'), '@​everyone');
  assert.equal(sent('<@&444444444444444444>erators'), '@​Moderators');
  assert.equal(sent('<@&444444444444444444> Squad'), '@​Mod Squad');
  assert.equal(sent('<@&222222222222222222>s'), '@​hunterss');
  // Nor can a role's own name ping, as a whole or inside.
  assert.equal(sent('<@&777777777777777777> now'), '@​everyone now');
  assert.equal(sent('<@&888888888888888888> hi'), '@Team (@​here) hi');
  setting('ferry_allow_mentions', '0');
  assert.equal(sent('<@&888888888888888888> hi'), '@​Team (@​here) hi');
  // Or with the text typed after it, or as a channel's name.
  assert.equal(sent('<@&999999999999999999>here'), '@​Ask @​here');
  assert.equal(sent('<#555555555555555556> hi'), '#Lounge_(@​everyone) hi');
  // Discord's own @everyone still pings next to a role.
  assert.equal(buildHavenContent({ guild_id: GUILD_ID, content: '@everyone <@&222222222222222222>', mention_everyone: true }),
    '@everyone @​hunters');
});

test('a picture or file link cannot ping, and still leads to the file', () => {
  // A bot can point its embed's picture anywhere. In a link the @ is written
  // %40, as a zero-width space would cut the link short.
  assert.equal(buildHavenContent({ content: 'live', embeds: [{ type: 'rich', image: { url: 'https://example.com/@everyone.png' } }] }),
    'live\nhttps://example.com/%40everyone.png');
  assert.equal(buildHavenContent({ content: '', embeds: [{ type: 'image', thumbnail: { url: 'https://example.com/@here.png?u=@Mod' } }] }),
    'https://example.com/%40here.png?u=%40Mod');
  assert.equal(buildHavenContent({ content: '', components: [{ type: 12, items: [{ media: { url: 'https://example.com/@Mod/a.png' } }] }] }),
    'https://example.com/%40Mod/a.png');
  // Markup that sanitizing removes cannot hide one, Discord's own @everyone
  // does not cover one, and a link without one is left as it is.
  assert.equal(buildHavenContent({ content: '@everyone', mention_everyone: true, attachments: [
    { url: 'https://cdn.discordapp.com/attachments/1/2/@<style></style>here.png' },
    { url: 'https://example.com/@someone/a.png' },
  ] }), '@everyone\nhttps://cdn.discordapp.com/attachments/1/2/%40here.png\nhttps://example.com/@someone/a.png');
  // A copy is found by the link as keepFiles reads it back, and the file
  // name its line shows gets the zero-width space.
  const msg = { content: '', attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/2/@everyone.pdf?ex=1' }] };
  const links = fileUrlsIn(buildHavenContent(msg));
  assert.deepEqual(links, ['https://cdn.discordapp.com/attachments/1/2/%40everyone.pdf?ex=1']);
  msg._files = new Map([[fileKey(links[0]), '[file:@everyone.pdf](/uploads/1-a.pdf|14 B)']]);
  assert.equal(buildHavenContent(msg), '[file:@​everyone.pdf](/uploads/1-a.pdf|14 B)');
  assert.equal(buildHavenContent({ content: '', message_snapshots: [{ message: { content: 'look', embeds: [{ type: 'rich', image: { url: 'https://example.com/@here.png' } }] } }] }),
    '> *Forwarded*\n> look\n> https://example.com/%40here.png', 'in a forward');
});

test('the cut to 4,000 characters cannot make a ping', () => {
  const pad = (n, ch = 'x') => ch.repeat(n);
  // Cut through "@heree", the text would end in a live "@here".
  assert.equal(buildHavenContent({ content: `${pad(3994)} @heree` }), `${pad(3994)} `);
  // The same goes for text that only grows past 4,000 after it was typed:
  // quoted as a forward, with a name put in for a mention, or with an embed.
  assert.equal(buildHavenContent({ content: '', message_snapshots: [{ message: { content: `${pad(3978)} @heree` } }] }),
    `> *Forwarded*\n> ${pad(3978)} `, 'in a forward');
  const id = '111111111111111111';
  const name = pad(32, 'A');
  assert.equal(buildHavenContent({ content: `<@${id}> ${pad(3960)} @heree`, mentions: [{ id, global_name: name }] }),
    `@${name} ${pad(3960)} `, 'after a name');
  assert.equal(buildHavenContent({ content: pad(3500), embeds: [{ type: 'rich', description: `${pad(493, 'y')} @heree` }] }),
    `${pad(3500)}\n${pad(493, 'y')} `, 'in an embed');
  // In front of a space, all 4,000 characters are kept.
  assert.equal(buildHavenContent({ content: `${pad(4000)} more` }), pad(4000));
  // This emoji is two UTF-16 units, and the cut never keeps only the first.
  assert.equal(buildHavenContent({ content: `${pad(3990)} hi 😀abcdefghij` }), `${pad(3990)} hi `);
  assert.equal(buildHavenContent({ content: `${pad(3999)}😀yy` }), pad(3999));
});
