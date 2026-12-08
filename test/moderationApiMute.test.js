'use strict';

// A timeout given through the moderation API or by a moderation bot tells
// the member how long it lasts. The bot route left the duration out, so the
// member read "You have been given a undefined min timeout".

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

// server.js opens its port as it loads, so it cannot be required here:
// take the notice each mute route sends and render it the way the app does.
test('both HTTP mute routes tell the member the timeout in minutes', () => {
  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const en = JSON.parse(fs.readFileSync(path.join(__dirname, '../public/locales/en.json'), 'utf8'));
  // As t() in public/js/i18n.js fills {{name}} placeholders.
  const t = (str, params) => Object.entries(params).reduce((s, [k, v]) => s.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'g'), String(v)), str);
  for (const route of ["app.post('/api/moderation/mute'", "app.post('/api/webhooks/:token/moderation/mute'"]) {
    const start = src.indexOf(route);
    assert.ok(start >= 0, route);
    const body = src.slice(start, src.indexOf('\n});', start));
    const notice = body.match(/s\.emit\('muted', (\{[^}]*\})\)/);
    assert.ok(notice, `${route} tells the member`);
    const data = new Function('durationMs', 'safeReason', 'expiresAt', `return ${notice[1]};`)(30 * 60 * 1000, 'spam', '2026-12-08 12:30:00');
    assert.equal(t(en.toasts.muted_reason, { duration: data.duration, reason: data.reason }),
      'You have been given a 30 min timeout: spam', route);
  }
});
