'use strict';
// Copy buttons go through _copyText: Haven Desktop's own clipboard, then the
// browser's clipboard API, then the older select-and-copy. A button says it
// copied only when one of them worked, and says Could not copy otherwise.
// Each test runs a button's real click handler, cut from its module, against
// _copyText and _copyTextFallback cut from app-ui.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'modules', file), 'utf8');
const UI = read('app-ui.js');
const method = (name) => {
  const i = new RegExp(`\\n(async )?${name}\\(`).exec(UI).index + 1;
  return UI.slice(i, UI.indexOf('\n},\n', i) + 3);
};

// From `from` (or `marker`) through the end of the statement at `marker`.
function cut(file, marker, from = marker) {
  const src = read(file);
  const start = src.indexOf(from);
  const at = src.indexOf(marker, start);
  assert.ok(start >= 0 && at >= 0, `${marker} not found in ${file}`);
  let depth = 0;
  for (let i = at; i < src.length; i++) {
    if (src[i] === '(' || src[i] === '{') depth++;
    else if (src[i] === ')' || src[i] === '}') depth--;
    else if (src[i] === ';' && depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`no end for ${marker} in ${file}`);
}

const BUTTONS = [
  { name: 'TOTP secret', file: 'app-settings.js', marker: "document.getElementById('totp-copy-secret')?.addEventListener('click'", id: 'totp-copy-secret', text: 'JBSWY3DPEHPK3PXP' },
  { name: '2FA backup codes', file: 'app-settings.js', marker: "document.getElementById('totp-copy-backup-btn')?.addEventListener('click'", id: 'totp-copy-backup-btn', text: 'b1\nb2' },
  { name: 'recovery codes', file: 'app-settings.js', marker: "document.getElementById('recovery-copy-btn')?.addEventListener('click'", id: 'recovery-copy-btn', text: 'r1\nr2' },
  { name: 'E2E verification code', file: 'app-platform.js', marker: "overlay.querySelector('#e2e-copy-code-btn').addEventListener", id: 'e2e-copy-code-btn', text: '12345 67890' },
  { name: 'server code', file: 'app-admin-controls.js', marker: "document.getElementById('copy-server-code-btn')?.addEventListener('click'", id: 'copy-server-code-btn', text: 'srv-code' },
  { name: 'channel code', file: 'app-channel-menu.js', marker: "document.getElementById('copy-code-btn').addEventListener('click'", id: 'copy-code-btn', text: 'chan-code' },
  { name: 'setup wizard code', file: 'app-admin.js', marker: "newCopy.addEventListener('click'", id: 'wizard-copy', text: 'wiz-code' },
  { name: 'tunnel address', file: 'app-context.js', marker: 'statusEl.onclick = () =>', id: 'tunnel-status', onclick: true, text: 'https://tunnel.example' },
  { name: 'status bar address', file: 'app-context.js', from: 'const _flashCopied', marker: "statusUrlEl.addEventListener('click'", id: 'status-server-url', text: 'https://haven.example' },
];

// desktop: Haven Desktop's clipboard bridge is there and works.
// clipboard: 'missing' (plain http) or 'refused' (the page's write is refused).
// selectCopies: whether the older select-and-copy works.
async function click(button, { desktop = false, clipboard, selectCopies }) {
  const els = {};
  const el = (id) => els[id] ||= { id, textContent: '', style: {}, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelectorAll: () => [] };
  el('totp-secret-text').textContent = 'JBSWY3DPEHPK3PXP';
  el('totp-backup-codes').querySelectorAll = () => [{ textContent: 'b1' }, { textContent: 'b2' }];
  el('recovery-codes-list').querySelectorAll = () => [{ textContent: 'r1' }, { textContent: 'r2' }];
  el('server-code-value').textContent = 'srv-code';
  const copied = [];
  const toasts = [];
  let selected = null;
  const ctx = {
    document: {
      getElementById: el,
      createElement: () => ({ style: {}, focus() {}, select() { selected = this.value; }, remove() {} }),
      body: { appendChild() {}, removeChild() {} },
      execCommand: () => { if (selectCopies) copied.push(selected); return selectCopies; },
    },
    window: desktop ? { havenDesktop: { clipboardWriteText: async (text) => { copied.push(text); return { ok: true }; } } } : {},
    navigator: clipboard === 'refused' ? { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } } : {},
    t: (key) => key,
    setTimeout: () => 0,
    console: { warn() {} },
  };
  const app = Object.assign(vm.runInNewContext(`({${method('_copyText')}${method('_copyTextFallback')}})`, ctx), {
    _showToast: (msg, type) => toasts.push([msg, type]),
    currentChannel: 'chan-code',
    channels: [{ code: 'chan-code', display_code: 'chan-code' }],
    _wizardChannelCode: 'wiz-code',
  });
  const bind = vm.runInNewContext(`(function (overlay, code, newCopy, statusEl, data, statusUrlEl, origin, urlVisible) {\n${cut(button.file, button.marker, button.from)}\n})`, ctx);
  bind.call(app, { querySelector: (sel) => el(sel.slice(1)) }, '12345 67890', el('wizard-copy'), el('tunnel-status'),
    { url: 'https://tunnel.example' }, el('status-server-url'), 'https://haven.example', true);
  const target = el(button.id);
  (button.onclick ? target.onclick : target.listeners.click)();
  await new Promise(resolve => setImmediate(resolve));
  const saidCopied = Object.values(els).some(e => /copied/.test(e.textContent)) || toasts.some(([, type]) => type === 'success');
  return { copied, toasts, saidCopied };
}

test('a copy button that could not copy says so, and never says Copied', async () => {
  for (const button of BUTTONS) {
    const r = await click(button, { clipboard: 'refused', selectCopies: false });
    assert.equal(r.saidCopied, false, button.name);
    assert.deepEqual(r.copied, [], button.name);
    assert.deepEqual(r.toasts, [['common.copy_failed', 'error']], button.name);
  }
});

test('on a plain http address, with no clipboard API, a copy button copies the older way', async () => {
  for (const button of BUTTONS) {
    const r = await click(button, { clipboard: 'missing', selectCopies: true });
    assert.equal(r.saidCopied, true, button.name);
    assert.deepEqual(r.copied, [button.text], button.name);
  }
});

test('in Haven Desktop a copy button copies through the app, where the page is refused', async () => {
  for (const button of BUTTONS) {
    const r = await click(button, { desktop: true, clipboard: 'refused', selectCopies: false });
    assert.equal(r.saidCopied, true, button.name);
    assert.deepEqual(r.copied, [button.text], button.name);
  }
});
