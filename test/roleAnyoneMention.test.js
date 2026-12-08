'use strict';

/**
 * "Allow anyone to @mention this role": a role an admin opens lets members
 * without mention_everyone ping it ("@valorant anyone on?"), while
 * @everyone, @here and every role left closed stay defused for them. No port is
 * opened; the socket paths are covered by roleAnyoneMention.integration.
 *
 *   node --test test/roleAnyoneMention.test.js
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-role-anyone-mention-'));
process.env.HAVEN_DATA_DIR = DATA;
delete process.env.HAVEN_DATABASE_URL;
const { initDatabase } = require('../src/database');
const { stripRoleMentions, GATED_ROLE_NAMES_SQL } = require('../src/socketHandlers/helpers');
const { pingedRecipients } = require('../src/pushMutes');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
let db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// What every defusing path does for a sender without mention_everyone.
const defuse = (text) => stripRoleMentions(text.replace(/(?<![\w@])@(everyone|here)\b/gi, '@\u200B$1'),
  db.prepare(GATED_ROLE_NAMES_SQL).all().map(r => r.name));
const addRole = (name, open) => db.prepare('INSERT INTO roles (name, level, scope, anyone_can_mention) VALUES (?, 1, \'server\', ?)')
  .run(name, open ? 1 : 0).lastInsertRowid;

// ── the column ────────────────────────────────────────────────────────────
test('every role starts closed, and a restart keeps what the admin chose', () => {
  const col = db.prepare('PRAGMA table_info(roles)').all().find(c => c.name === 'anyone_can_mention');
  assert.ok(col, 'the column exists');
  assert.equal(col.dflt_value, '0');
  assert.deepEqual(db.prepare('SELECT DISTINCT anyone_can_mention AS v FROM roles').all(), [{ v: 0 }], 'the stock roles are closed');

  const member = db.prepare("SELECT id FROM roles WHERE name = 'Member'").get().id;
  db.prepare('UPDATE roles SET anyone_can_mention = 1 WHERE id = ?').run(member);
  db.close();
  db = initDatabase();
  assert.equal(db.prepare('SELECT anyone_can_mention FROM roles WHERE id = ?').get(member).anyone_can_mention, 1);
  db.prepare('UPDATE roles SET anyone_can_mention = 0 WHERE id = ?').run(member);
});

// ── who may ping what ─────────────────────────────────────────────────────
test('a member pings open roles; @everyone, @here and closed roles stay defused', () => {
  addRole('Valorant', true);
  addRole('Overwatch', true);
  addRole('Mods', false);
  assert.equal(defuse('@Valorant anyone on?'), '@Valorant anyone on?');
  assert.equal(defuse('@valorant anyone on?'), '@valorant anyone on?', 'case does not matter');
  assert.equal(defuse('@Valorant @Mods @everyone @here'), '@Valorant @\u200BMods @\u200Beveryone @\u200Bhere');
  assert.equal(defuse('@Valorant @Overwatch tonight?'), '@Valorant @Overwatch tonight?', 'every open role, not just one');
});

test('text that would also ping a closed role stays defused', () => {
  addRole('Minecraft', true);
  addRole('minecraft', false);
  assert.equal(defuse('@Minecraft tonight?'), '@\u200BMinecraft tonight?', 'a closed role of the same name');
  addRole('Halo Squad', true);
  addRole('Halo', false);
  assert.equal(defuse('@Halo Squad tonight?'), '@\u200BHalo Squad tonight?', 'its name pings the closed @Halo too');
});

test('a closed role that cannot be @mentioned defuses nothing, as it pings nobody', () => {
  addRole('Apex Legends', true);
  db.prepare('UPDATE roles SET mentionable = 0 WHERE id = ?').run(addRole('Apex', false));
  assert.equal(defuse('@Apex Legends tonight?'), '@Apex Legends tonight?');
});

// Ferry keeps its own rule for messages from Discord.
test('send, threads, polls, scheduled messages, bots and PostgreSQL posting defuse role pings by the same rule', () => {
  const messages = read('src/socketHandlers/messages.js');
  assert.equal((messages.match(/db\.prepare\(GATED_ROLE_NAMES_SQL\)\.all\(\)/g) || []).length, 2,
    'send-message and pingSafe (threads, polls, scheduled messages)');
  assert.match(read('src/socketHandlers/postgresPosting.js'), /await db\.prepare\(GATED_ROLE_NAMES_SQL\)\.all\(\)/);
  assert.match(read('server.js'), /db\.prepare\(GATED_ROLE_NAMES_SQL\)\.all\(\)/, 'botPingSafe (bot posts and edits)');
  for (const file of ['src/socketHandlers/messages.js', 'src/socketHandlers/postgresPosting.js', 'server.js']) {
    assert.ok(!read(file).includes("prepare('SELECT name FROM roles')"), `${file} reads only the gated roles`);
  }
});

test('the PostgreSQL baseline has the column too', () => {
  assert.match(read('src/db/postgres/001-schema.sql'), /"anyone_can_mention" BIGINT NOT NULL DEFAULT 0,/);
});

// ── push recipients ───────────────────────────────────────────────────────
test('a member\'s ping of an open role pushes to its holders, a defused one does not', () => {
  const user = (name) => db.prepare("INSERT INTO users (username, password_hash) VALUES (?, 'x')").run(name).lastInsertRowid;
  const [sender, gamer, mod] = [user('sender'), user('gamer'), user('mod')];
  const channel = db.prepare("INSERT INTO channels (name, code, created_by) VALUES ('general', 'anyone01', ?)").run(sender).lastInsertRowid;
  const valorant = db.prepare("SELECT id FROM roles WHERE name = 'Valorant'").get().id;
  const mods = db.prepare("SELECT id FROM roles WHERE name = 'Mods'").get().id;
  db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?), (?, ?)').run(gamer, valorant, mod, mods);

  const pinged = pingedRecipients(db, { channelId: channel, userIds: [gamer, mod], messageContent: defuse('@Valorant @Mods anyone on?') });
  assert.deepEqual([...pinged], [gamer]);
});

// ── client ────────────────────────────────────────────────────────────────
const mod = async (name) => (await import(pathToFileURL(path.join(ROOT, 'public/js/modules', name)).href)).default;

// Unknown _-methods are no-ops, the way a mixin missing from the test would be.
const appOf = (state) => new Proxy(state, {
  get: (o, k) => (k in o ? o[k] : (typeof k === 'string' && k.startsWith('_') ? () => {} : undefined)),
});

test('the role list keeps which roles anyone may ping', async () => {
  const U = await mod('app-utilities.js');
  const app = appOf({ ...U, socket: { emit: (ev, _data, cb) => cb({ roles: [
    { id: 1, name: 'Valorant', mentionable: 1, anyone_can_mention: 1 },
    { id: 2, name: 'Mods', mentionable: 1, anyone_can_mention: 0 },
    { id: 3, name: 'Cosmetic', mentionable: 0, anyone_can_mention: 1 },
  ] }) } });
  app._refreshMentionableRoles();
  assert.deepEqual(app._mentionableRoles.map(r => [r.name, r.anyoneCanMention]), [['Valorant', true], ['Mods', false]],
    'a role that cannot be @mentioned at all stays out');
});

// The @ list's HTML for what was typed after the @.
async function mentionList(query, user, hasPerm, members,
  roles = [{ id: 1, name: 'Valorant', anyoneCanMention: true }, { id: 2, name: 'Vault Mods', anyoneCanMention: false }]) {
  const A = await mod('app-autocomplete.js');
  const dropdown = { innerHTML: '', style: {}, parentElement: null, querySelectorAll: () => [], appendChild() {} };
  global.document = { getElementById: (id) => id === 'mention-dropdown' ? dropdown : null, addEventListener() {} };
  global.t = (k) => k;
  try {
    A._showMentionDropdown.call({
      ...A, mentionQuery: query, channelMembers: members, _nicknames: {}, user,
      _hasPerm: (p) => hasPerm === p, _escapeHtml: (s) => String(s),
      _mentionableRoles: roles,
    });
    return dropdown.innerHTML;
  } finally { delete global.document; delete global.t; }
}

test('the @ list offers open roles to everyone and every role to those allowed', async () => {
  const offered = async (user, hasPerm) => [...(await mentionList('va', user, hasPerm, [{ id: 9, username: 'Dave', loginName: 'dave' }]))
    .matchAll(/data-username="([^"]*)" data-role="1"/g)].map(m => m[1]);
  assert.deepEqual(await offered({ id: 5 }, null), ['Valorant']);
  assert.deepEqual(await offered({ id: 5 }, 'mention_everyone'), ['Valorant', 'Vault Mods']);
  assert.deepEqual(await offered({ id: 5, isAdmin: true }, null), ['Valorant', 'Vault Mods']);
});

test('an open role in the @ list leaves Enter on the first member for a member, unless typed in full', async () => {
  const picked = async (query, members = [{ id: 9, username: 'Alice', loginName: 'alice' }], hasPerm = null, roles) =>
    ((await mentionList(query, { id: 5 }, hasPerm, members, roles)).match(/mention-item active" data-username="([^"]*)"/) || [])[1];
  assert.equal(await picked('al'), 'alice', '"al" is in Valorant too');
  assert.equal(await picked('a'), 'alice');
  assert.equal(await picked('valo'), 'Valorant', 'the role is picked when no member matches');
  const fan = [{ id: 9, username: 'ValorantFan', loginName: 'valorantfan' }];
  assert.equal(await picked('valorant', fan), 'Valorant', 'a name typed in full is not swapped for a longer one');
  assert.equal(await picked('valo', fan), 'valorantfan');
  assert.equal(await picked('valorant', fan, 'mention_everyone'), undefined, 'nothing is picked for a holder, as before');
  const squadFirst = [{ id: 3, name: 'Valorant Squad', anyoneCanMention: true }, { id: 1, name: 'Valorant', anyoneCanMention: true }];
  assert.equal(await picked('valorant', [], null, squadFirst), 'Valorant', 'nor for a longer role listed first');
  assert.equal(await picked('valorant', fan, null, squadFirst), 'Valorant');
  assert.equal(await picked('valo', [], null, squadFirst), 'Valorant Squad', 'the first role, when none is typed in full');
  const haloLast = ['Halo Squad', 'Halo Infinite', 'Halo MCC', 'Halo Reach', 'Halo 3', 'Halo']
    .map((name, i) => ({ id: 10 + i, name, anyoneCanMention: true }));
  assert.equal(await picked('halo', [], null, haloLast), 'Halo', 'nor cut from a list of more than five');
});

// The role editor: the switch sits with the other role switches, is locked
// for a role manager without Mention @everyone or while the role cannot be
// @mentioned at all, and Save sends it.
async function roleEditor(user, perms, role) {
  const R = await mod('app-roles.js');
  const els = new Map();
  const makeEl = (id) => ({
    id, value: '', checked: false, style: {}, innerHTML: '', listeners: {}, parentElement: { style: {} },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    querySelector: () => null, querySelectorAll: () => [],
    cloneNode: () => makeEl(id), parentNode: { replaceChild: (fresh) => els.set(id, fresh) },
  });
  global.document = { getElementById: (id) => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); } };
  global.t = (k) => k;
  const sent = [];
  const app = appOf({
    ...R, user, _allRoles: [role], _selectedRoleId: role.id,
    _hasPerm: (p) => perms.includes(p), _escapeHtml: (s) => String(s),
    _wireRoleGradientFields: () => () => ({ color2: null, shimmer: false }),
    _roleEmit: (ev, payload) => sent.push([ev, payload]),
  });
  app._renderRoleDetail();
  const html = global.document.getElementById('role-detail-panel').innerHTML;
  const save = (checked) => {
    global.document.getElementById('role-edit-anyone-can-mention').checked = checked;
    global.document.getElementById('save-role-btn').listeners.click();
    return sent.at(-1)[1].anyoneCanMention;
  };
  return { html, save, done: () => { delete global.document; delete global.t; } };
}

test('the role editor shows the switch after Can be @mentioned and saves it', async () => {
  const ed = await roleEditor({ id: 1, isAdmin: true }, [], { id: 4, name: 'Valorant', level: 1, permissions: [], anyone_can_mention: 1 });
  try {
    const box = ed.html.match(/<input type="checkbox" id="role-edit-anyone-can-mention"[^>]*>/);
    assert.ok(box, 'the switch is drawn');
    assert.match(box[0], / checked/);
    assert.doesNotMatch(box[0], /disabled/);
    assert.ok(ed.html.indexOf('role_form.mentionable_hint') < ed.html.indexOf('role_form.anyone_can_mention<'), 'next to Can be @mentioned');
    assert.ok(ed.html.includes('role_form.anyone_can_mention_hint'));
    assert.equal(ed.save(true), true);
    assert.equal(ed.save(false), false);
  } finally { ed.done(); }
});

test('a role manager without Mention @everyone sees the switch locked', async () => {
  const ed = await roleEditor({ id: 2, isAdmin: false, effectiveLevel: 50 }, ['manage_roles'], { id: 4, name: 'Valorant', level: 1, permissions: [], anyone_can_mention: 0 });
  try {
    const box = ed.html.match(/<input type="checkbox" id="role-edit-anyone-can-mention"[^>]*>/);
    assert.match(box[0], /disabled/);
    assert.doesNotMatch(box[0], / checked/);
    const mentionable = global.document.getElementById('role-edit-mentionable');
    mentionable.checked = true;
    mentionable.listeners.change();
    assert.equal(global.document.getElementById('role-edit-anyone-can-mention').disabled, true, 'Can be @mentioned does not unlock it');
  } finally { ed.done(); }
});

test('the switch is locked while the role cannot be @mentioned, and follows that switch', async () => {
  const ed = await roleEditor({ id: 1, isAdmin: true }, [], { id: 4, name: 'Valorant', level: 1, permissions: [], mentionable: 0, anyone_can_mention: 1 });
  try {
    const box = ed.html.match(/<input type="checkbox" id="role-edit-anyone-can-mention"[^>]*>/);
    assert.match(box[0], /disabled/, 'drawn locked');
    assert.match(box[0], / checked/, 'still shows what was saved');
    assert.match(ed.html, /<label class="toggle-row" style="margin-top:8px;opacity:\.55;">\s*<span>settings\.admin\.role_form\.anyone_can_mention</, 'drawn dimmed');
    const mentionable = global.document.getElementById('role-edit-mentionable');
    const anyone = global.document.getElementById('role-edit-anyone-can-mention');
    mentionable.checked = true;
    mentionable.listeners.change();
    assert.equal(anyone.disabled, false, 'ticking Can be @mentioned unlocks it');
    assert.equal(anyone.parentElement.style.opacity, '');
    mentionable.checked = false;
    mentionable.listeners.change();
    assert.equal(anyone.disabled, true, 'unticking it locks it again');
    assert.equal(anyone.parentElement.style.opacity, '.55');
  } finally { ed.done(); }
});
