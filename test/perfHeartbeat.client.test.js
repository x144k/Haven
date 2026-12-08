'use strict';
// The automatic perf diagnostics evaluate the FPS readings every 15 s and
// log a quiet "[Haven Perf]" heartbeat on every 4th report, once a minute.
// The readings are a rolling window that stops growing at 60, so the
// heartbeat has to count reports, not readings: 60 % 4 is 0, so counting
// readings made it log on every report once the window was full.
//
//   node --test test/perfHeartbeat.client.test.js
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

async function startDiagnostics() {
  const { default: ctx } = await import(pathToFileURL(path.join(__dirname, '..', 'public/js/modules/app-context.js')).href);
  global.document = {
    hidden: false,
    querySelectorAll: () => [],
    getElementById: () => null,
    documentElement: { classList: { contains: () => false }, getAttribute: () => null },
  };
  // No frames ever arrive, so the test controls the readings.
  global.requestAnimationFrame = () => 1;
  global.cancelAnimationFrame = () => {};
  const app = new Proxy({ _perfDiag: null }, { get: (t, k) => (k in t ? t[k] : () => {}) });
  ctx._startPerfDiagnostics.call(app);
  return { app };
}

test.beforeEach(() => { test.mock.timers.enable({ apis: ['setInterval'] }); });
test.afterEach(() => {
  test.mock.timers.reset();
  test.mock.restoreAll();
  delete global.document;
  delete global.requestAnimationFrame;
  delete global.cancelAnimationFrame;
});

test('with the 60-reading window full, the heartbeat logs once a minute, not every 15 s', async () => {
  const { app } = await startDiagnostics();
  for (let i = 0; i < 60; i++) app._perfDiag.samples.push({ fps: 60, ts: Date.now() });
  const log = test.mock.method(console, 'log', () => {});
  for (let i = 0; i < 40; i++) test.mock.timers.tick(15000);   // 10 minutes of reports
  const heartbeats = log.mock.calls.filter(c => String(c.arguments[0]).startsWith('[Haven Perf]'));
  app._perfDiag.stop();
  assert.equal(heartbeats.length, 10);
});
