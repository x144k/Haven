'use strict';

// The 'plugins' preference: the built-in client plugins a member turned on or
// off, and the settings they changed, so the choices follow the account to
// every device (public/js/plugin-runtime.js). The value is JSON:
//
//   { "v": 1, "at": <last change, ms>, "on": { "Id": true }, "cfg": { "Id": { "key": value } } }
//
// The server does not know each plugin's settings, so it checks the shape, the
// ids, the nesting depth and the size, and stores only those fields.

const MAX_PLUGIN_PREFS_LENGTH = 32000;
const MAX_PLUGINS = 200;
const MAX_DEPTH = 6; // levels inside one plugin's settings; the built-in plugins use 1
const PLUGIN_ID = /^[A-Za-z][A-Za-z0-9]{0,47}$/;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function shallowEnough(value, depth) {
  if (!value || typeof value !== 'object') return true;
  if (depth >= MAX_DEPTH) return false;
  return Object.values(value).every(item => shallowEnough(item, depth + 1));
}

function pick(source, keep) {
  const out = {};
  if (!isPlainObject(source)) return out;
  let count = 0;
  for (const [id, value] of Object.entries(source)) {
    if (!PLUGIN_ID.test(id) || !keep(value)) continue;
    if (++count > MAX_PLUGINS) break;
    out[id] = value;
  }
  return out;
}

// The stored form of `raw`, or null to refuse it.
function cleanPluginPrefs(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_PLUGIN_PREFS_LENGTH) return null;
  let data;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!isPlainObject(data)) return null;
  const at = data.at;
  if (!Number.isSafeInteger(at) || at <= 0) return null;
  const on = pick(data.on, value => typeof value === 'boolean');
  const cfg = pick(data.cfg, value => isPlainObject(value) && shallowEnough(value, 0));
  const stored = JSON.stringify({ v: 1, at, on, cfg });
  return stored.length <= MAX_PLUGIN_PREFS_LENGTH ? stored : null;
}

module.exports = { cleanPluginPrefs, MAX_PLUGIN_PREFS_LENGTH };
