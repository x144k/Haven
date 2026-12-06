'use strict';

// A DM edit that cannot be encrypted is not sent. Before, the edit went out as
// plaintext, and the server checks the envelope only in group DMs and in DMs
// with a bot, so a 1:1 DM between two people stored the plaintext. A new
// message already worked this way.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('an edit that cannot be encrypted is not sent, and the member is told', () => {
  const src = read('public/js/modules/app-message-content.js');
  const encrypt = src.indexOf('newContent = await this._e2eEncryptText(partner, newContent);');
  const emit = src.indexOf("this.socket.emit('edit-message'", encrypt);
  assert.ok(encrypt > 0 && emit > encrypt, 'the edit is encrypted before it is sent');
  const failure = src.slice(encrypt, emit).match(/catch \(err\) \{([\s\S]*?)\n {6}\}/);
  assert.ok(failure, 'a failed encryption is caught');
  assert.match(failure[1], /this\._showToast\(t\('toasts\.encryption_failed_edit_not_saved'\), 'error'\);\s*return;/);
});

test('the warning has English text', () => {
  const en = JSON.parse(read('public/locales/en.json'));
  assert.equal(typeof en.toasts.encryption_failed_edit_not_saved, 'string');
});
