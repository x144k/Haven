'use strict';

// The time and date helpers in app-utilities.js reuse one Intl.DateTimeFormat
// per locale and option set, where each toLocale*String call used to build a
// new one. What they print must not change.

process.env.TZ = 'UTC';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'public/js/modules/app-utilities.js'), 'utf8');

function loadApp(prefs = {}) {
  const counter = { built: 0 };
  function DateTimeFormat(...args) { counter.built++; return new Intl.DateTimeFormat(...args); }
  const CountingIntl = Object.assign(Object.create(Intl), { DateTimeFormat });
  const context = vm.createContext({ module: { exports: {} }, Intl: CountingIntl, Date, Number, JSON, Object, Map, console });
  vm.runInContext(SOURCE.replace(/^export default/m, 'module.exports ='), context, { filename: 'app-utilities.js' });
  const app = Object.create(context.module.exports);
  app._userPrefs = prefs;
  return { app, counter };
}

const WHEN = [new Date(Date.UTC(2026, 5, 7, 17, 37, 5)), new Date(Date.UTC(2025, 11, 31, 23, 59, 59)), '2026-02-01T08:05:00Z'];
const OPTION_SETS = [
  undefined, {}, { hour: '2-digit', minute: '2-digit' }, { weekday: 'long' }, { year: 'numeric', month: '2-digit', day: '2-digit' },
  { timeStyle: 'short' }, { dateStyle: 'full' }, { dateStyle: 'medium', timeStyle: 'short' }, { month: 'short', day: 'numeric' },
  { hour: 'numeric' }, { timeZoneName: 'short' },
];

test('each helper prints exactly what its old toLocale call printed', () => {
  for (const prefs of [{}, { timezone: 'America/New_York', time_format: '24' }, { timezone: 'Asia/Kolkata', time_format: '12' }]) {
    const { app } = loadApp(prefs);
    for (const locale of [undefined, 'en-US', 'de-DE', 'ja-JP']) {
      for (const opts of OPTION_SETS) {
        for (const when of WHEN) {
          const d = new Date(when);
          const label = `${JSON.stringify(prefs)} ${locale} ${JSON.stringify(opts)} ${d.toISOString()}`;
          const timeOpts = app._dtOpts(opts ?? { hour: '2-digit', minute: '2-digit' });
          const plainOpts = app._dtOpts(opts ?? {});
          if (!('dateStyle' in (opts || {}))) assert.equal(app._fmtTime(when, opts, locale), d.toLocaleTimeString(locale, timeOpts), `time ${label}`);
          if (!('timeStyle' in (opts || {}))) assert.equal(app._fmtDate(when, opts, locale), d.toLocaleDateString(locale, plainOpts), `date ${label}`);
          assert.equal(app._fmtDateTime(when, opts, locale), d.toLocaleString(locale, plainOpts), `date and time ${label}`);
        }
      }
    }
  }
});

test('a message list builds each formatter once', () => {
  const { app, counter } = loadApp({ timezone: 'Europe/Paris' });
  app._userTimeZone(); // checks the zone once, with a formatter of its own
  const zoneCheck = counter.built;
  for (let i = 0; i < 80; i++) {
    const at = Date.UTC(2026, 5, 7, 12, i);
    app._fmtTime(at);
    app._fmtDate(at, { year: 'numeric', month: '2-digit', day: '2-digit' });
    app._fmtDateTime(at);
  }
  assert.equal(counter.built - zoneCheck, 3, 'one formatter for each kind of call');
});

test('a new zone or hour cycle gets a formatter of its own', () => {
  const { app } = loadApp({ timezone: 'UTC', time_format: '24' });
  const at = Date.UTC(2026, 5, 7, 17, 37);
  assert.equal(app._fmtTime(at, undefined, 'en-US'), '17:37');
  app._userPrefs = { timezone: 'America/Los_Angeles', time_format: '12' };
  assert.equal(app._fmtTime(at, undefined, 'en-US'), '10:37 AM');
});

test('a value that is not a date prints Invalid Date, as before, instead of throwing', () => {
  const { app } = loadApp();
  assert.equal(app._fmtTime('not a date'), new Date('not a date').toLocaleTimeString());
  assert.equal(app._fmtDate(undefined), 'Invalid Date');
  assert.equal(app._fmtDateTime(NaN), 'Invalid Date');
});
