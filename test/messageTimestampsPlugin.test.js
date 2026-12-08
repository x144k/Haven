'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const pluginSource = fs.readFileSync(path.join(ROOT, 'plugins/MessageTimestamps.plugin.js'), 'utf8');
const messagesSource = fs.readFileSync(path.join(ROOT, 'public/js/modules/app-messages.js'), 'utf8');

class FakeElement {
  constructor(className = '', dataset = {}, text = '') {
    this.className = className;
    this.dataset = dataset;
    this.textContent = text;
    this.parentNode = null;
    this.children = [];
  }

  get nextSibling() {
    const siblings = this.parentNode ? this.parentNode.children : [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, ref) {
    child.parentNode = this;
    const at = ref ? this.children.indexOf(ref) : -1;
    if (at < 0) this.children.push(child); else this.children.splice(at, 0, child);
    return child;
  }

  querySelector(selector) {
    const name = selector.replace(/^\./, '');
    for (const child of this.children) {
      if (child.className.split(/\s+/).includes(name)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

// Same wrapper as public/js/plugin-loader.js, with a fake document passed in.
function loadPlugin(document) {
  const _win = {};
  new Function('HavenApi', '_win', 'document', pluginSource)({}, _win, document);
  return new _win.MessageTimestamps();
}

test('the time label it reads is the one the message list renders', () => {
  const rendered = messagesSource.match(/<span class="message-time"\$\{this\._timeAttr\(/g) || [];
  assert.equal(rendered.length, 2, 'full and promoted-compact messages both render .message-time with data-ftime');
});

test('adds a relative time after the time label of each message', () => {
  const header = new FakeElement('message-header');
  header.appendChild(new FakeElement('message-author', {}, 'alice'));
  const ftime = new Date(Date.now() - 5 * 60000 - 1000).toISOString();
  const time = header.appendChild(new FakeElement('message-time', { ftime }, 'Today at 5:37 PM'));
  const msg = new FakeElement('message');
  msg.appendChild(header);
  const document = {
    querySelectorAll: selector => (selector.split(/,\s*/).includes('.message') ? [msg] : []),
    createElement: () => new FakeElement(),
  };

  loadPlugin(document)._updateTimestamps();

  const badge = msg.querySelector('.msg-relative-time');
  assert.ok(badge, 'a relative time badge is added');
  assert.equal(time.nextSibling, badge);
  assert.equal(badge.textContent, '5m ago');
});

test('gives a grouped follow-up the relative time as the tooltip of its hover time', () => {
  assert.match(messagesSource, /el\.className = 'message-compact'[\s\S]*?el\.dataset\.time = msg\.created_at;[\s\S]*?<span class="compact-time">/,
    'compact rows keep their timestamp in data-time and show their time in .compact-time');
  const time = new FakeElement('compact-time', {}, '05:37 PM');
  const msg = new FakeElement('message-compact', { time: new Date(Date.now() - 5 * 60000 - 1000).toISOString() });
  msg.appendChild(time);
  msg.appendChild(new FakeElement('message-body'));
  const document = {
    querySelectorAll: selector => (selector.split(/,\s*/).includes('.message-compact') ? [msg] : []),
    createElement: () => new FakeElement(),
  };

  loadPlugin(document)._updateTimestamps();

  assert.equal(time.title, '5m ago');
  assert.equal(time.textContent, '05:37 PM', 'the hover time itself is unchanged');
  assert.equal(msg.querySelector('.msg-relative-time'), null, 'no badge is added to the row');
});
