'use strict';

// Per-member reads: a member's channels and permission overrides are found by
// index instead of by reading every row.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-member-reads-'));
process.env.HAVEN_DATA_DIR = DATA;
const { initDatabase } = require('../src/database');
const db = initDatabase();

test.after(() => {
  db.close();
  fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const plan = (sql, ...args) => db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' | ');

test('a member\'s channels and permission overrides are found by index', () => {
  const memberships = plan('SELECT channel_id FROM channel_members WHERE user_id = ?', 1);
  assert.match(memberships, /SEARCH channel_members USING COVERING INDEX idx_channel_members_user/);
  const override = plan('SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = ? AND channel_id IS NULL', 1, 'kick_user');
  assert.match(override, /SEARCH user_role_perms USING INDEX idx_user_role_perms_user/);
});
