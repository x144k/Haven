/**
 * Haven Plugins: built-in plugins that each member switches on for their
 * own account, in the spirit of Vencord. Server plugins (.plugin.js files an
 * admin drops into plugins/) still load through plugin-loader.js, which
 * registers them here so both kinds share one list in Settings.
 *
 * A built-in plugin is an ES module in /js/plugins/ whose default export is
 * a plain object. Every field except id is optional:
 *
 *   export default {
 *     id: 'ClearURLs',                       // the catalog entry below
 *     settings: {                            // drawn as a form in Settings
 *       extra: { type: 'string', label: 'Also remove', default: '' },
 *     },
 *     start(ctx) {}, stop(ctx) {},
 *     onSettingsChange(key, value, ctx) {},
 *
 *     // Called by the app while the plugin is on:
 *     onBeforeSend(msg, ctx) {},       // msg = { content, channel }: change
 *                                      // msg.content, or return false to hold it
 *     onBeforeEdit(msg, ctx) {},       // msg = { content, channel, messageId }
 *     renderMessage(el, msg, ctx) {},  // decorate a message as it is drawn
 *     messageMenu(target, ctx) {},     // return [{ label, icon, danger, action }]
 *     userMenu(target, ctx) {},        // the same, for a member
 *     onTyping(info, ctx) {},          // return false to keep typing to yourself
 *     transformFile(file, ctx) {},     // return a File to upload instead
 *     commands: [{ name, args, description, execute(arg, ctx) }],
 *     socket: { 'event-name'(data, ctx) {} },
 *     styles: '.css { }',
 *   };
 *
 * Setting types: boolean, string (multiline: true for a text box), number
 * and slider (min, max, step), select (options: [{ label, value }]) and json
 * (structured data the plugin manages itself; never drawn).
 *
 * A plugin's code loads only once it is switched on or its settings open.
 * Everything it registers through ctx (styles, listeners, timers, observers,
 * patches, socket handlers) is undone when it stops, so plugins switch on and
 * off without a reload. A plugin that throws is logged and skipped: it never
 * stops a message from being sent or drawn.
 *
 * Choices are kept in this browser and on the account (the 'plugins'
 * preference, checked by src/pluginPrefs.js), so they follow the member to
 * other devices. A plugin marked local keeps its settings in this browser.
 */
window.HavenPlugins = (function () {
  'use strict';

  const STORE_KEY = 'haven_plugins';
  const PREF_KEY = 'plugins';
  const SYNC_LIMIT = 32000; // the server refuses longer values (src/pluginPrefs.js)
  const PLUGIN_DIR = '/js/plugins/';

  // The page's <div id="app"> is also window.app until app.js puts the
  // HavenApp there, so an element is not the app.
  const getApp = () => { const app = window.app; return app && !app.nodeType ? app : null; };

  // ── Built-in catalog ──
  // What Settings lists before any plugin code has loaded. `file` is the
  // module in /js/plugins/, `settings` says whether it has a form to open.
  const CATALOG = [
    { id: 'ClearURLs', name: 'Clear URLs', file: 'clear-urls.js', settings: true, tags: ['privacy', 'chat'],
      description: 'Removes tracking parameters (utm_*, fbclid, si and others) from links in the messages you send.' },
    { id: 'SilentTyping', name: 'Silent Typing', file: 'silent-typing.js', settings: true, tags: ['privacy'],
      description: 'Others no longer see when you are typing.' },
    { id: 'AnonymiseFileNames', name: 'Anonymise File Names', file: 'anonymise-file-names.js', settings: true, tags: ['privacy', 'uploads'],
      description: 'Gives your uploads random names, so the original file names never leave your device.' },
    { id: 'TextReplace', name: 'Text Replace', file: 'text-replace.js', settings: true, tags: ['chat'],
      description: 'Your own find-and-replace rules for the messages you send. Plain text or /regex/.' },
    { id: 'MessageTags', name: 'Message Tags', file: 'message-tags.js', settings: true, tags: ['chat', 'commands'],
      description: 'Save snippets and send them with /tag name. /tag add and /tag remove manage them.' },
    { id: 'MoreKaomoji', name: 'More Kaomoji', file: 'more-kaomoji.js', settings: false, tags: ['chat', 'commands', 'fun'],
      description: 'Adds kaomoji commands such as /happy, /shy, /bear and /sparkles.' },
    { id: 'Unindent', name: 'Unindent', file: 'unindent.js', settings: false, tags: ['chat', 'developers'],
      description: 'Removes the shared indentation from code blocks you send, so pasted code lines up.' },
    { id: 'ViewRaw', name: 'View Raw', file: 'view-raw.js', settings: false, tags: ['chat', 'developers'],
      description: 'Adds View raw and Copy raw text to the message menu, to see a message as it was typed.' },
    { id: 'KeywordNotify', name: 'Keyword Notify', file: 'keyword-notify.js', settings: true, tags: ['notifications'],
      description: 'Highlights messages that contain your keywords and alerts you, the way a mention does.' },
    { id: 'RevealAllSpoilers', name: 'Reveal All Spoilers', file: 'reveal-all-spoilers.js', settings: false, tags: ['chat'],
      description: 'Ctrl+click a spoiler to reveal every spoiler on screen. Ctrl+click again to hide them.' },
    { id: 'UserNotes', name: 'User Notes', file: 'user-notes.js', settings: false, tags: ['people'], local: true,
      description: 'Private notes on members: right-click someone to write one, and a 📝 by their name shows it. Notes stay in this browser.' },
    { id: 'CallTimer', name: 'Call Timer', file: 'call-timer.js', settings: false, tags: ['voice'],
      description: 'Shows how long you have been in the voice channel.' },
    { id: 'VcNarrator', name: 'Voice Narrator', file: 'vc-narrator.js', settings: true, tags: ['voice', 'accessibility'],
      description: 'Says out loud when someone joins or leaves your voice channel. Speech is made on your device.' },
    { id: 'LastChannel', name: 'Last Channel', file: 'last-channel.js', settings: false, tags: ['navigation'], local: true, enabledByDefault: true,
      description: 'Haven starts on the channel or DM you had open last time, instead of the welcome screen. Each device remembers its own.' },
    { id: 'MentionBadges', name: 'Mention Badges', file: 'mention-badges.js', settings: false, tags: ['notifications'], enabledByDefault: true,
      description: 'Pings stand out in the channel list: unread channels get a bold name, and only an @mention of your name, a reply to you or a DM gets a red count. Other unread counts are plain. Announcement channels keep their gold count.' },
    { id: 'MentionHighlight', name: 'Mention Highlight', file: 'mention-highlight.js', settings: false, tags: ['notifications'], enabledByDefault: true,
      description: 'Pings stand out in the chat too: a message that @mentions you or a role you hold, uses @everyone or @here, or replies to you gets a tinted row with a bar down its left side.' },
    { id: 'NotificationPrompt', name: 'Notification Prompt', file: 'notification-prompt.js', settings: false, tags: ['notifications'], local: true, enabledByDefault: true,
      description: 'Offers once to turn on notifications for DMs and mentions, in a browser or in Haven added to your home screen. Each device asks once per account.' },
    { id: 'ConsoleShortcuts', name: 'Console Shortcuts', file: 'console-shortcuts.js', settings: true, tags: ['developers'],
      description: 'For tinkerers: $app, $socket, $plugins and $api in the browser console, and an optional log of socket traffic.' },
  ].map(entry => Object.freeze({ authors: ['Haven'], ...entry, tags: Object.freeze(entry.tags || []) }));

  const HOOKS = {
    onBeforeSend: 'send', onBeforeEdit: 'edit', renderMessage: 'render',
    messageMenu: 'messageMenu', userMenu: 'userMenu', onTyping: 'typing', transformFile: 'file',
  };
  const COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

  const records = new Map();   // id -> record (catalog order, then server plugins)
  const hooks = Object.fromEntries(Object.values(HOOKS).map(name => [name, []]));
  const commands = new Map();  // slash command -> { id, def, ctx, cmd }
  const warned = new Set();
  let importer = (url) => import(url);
  let state = readState();
  let remoteKnown = false;     // the server's copy has been seen this session
  let lastSynced = null;
  let syncTimer = null;
  let ui = null, uiLoading = null, uiContainer = null;

  for (const meta of CATALOG) records.set(meta.id, newRecord(meta, 'builtin'));

  function newRecord(meta, source, adapter = null) {
    return { meta, source, adapter, def: null, loading: null, running: false, want: false, ctx: null, error: null, queue: Promise.resolve() };
  }

  // ── i18n ──
  // t() comes from i18n.js. A key the catalog lacks comes back unchanged,
  // which falls through to the English text written here.
  function tr(key, fallback, vars) {
    try {
      if (typeof t === 'function') {
        const text = t(key, vars);
        if (text && text !== key) return text;
      }
    } catch { /* i18n not ready: English below */ }
    return String(fallback).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => (vars && vars[name] != null ? vars[name] : ''));
  }

  function warnOnce(id, what, err) {
    const key = `${id}:${what}`;
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(`[Plugins] ${id}: ${what} failed`, err);
  }

  function suppressed() {
    return !!window.HavenPluginLoader?.suppressed;
  }

  // ── Stored choices ──
  // { v: 1, at: <last change, ms>, on: { id: bool }, cfg: { id: { key: value } } }
  // Only settings that differ from their default are kept.
  function emptyState() { return { v: 1, at: 0, on: {}, cfg: {} }; }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeState(raw) {
    const out = emptyState();
    if (!isPlainObject(raw)) return out;
    if (Number.isFinite(raw.at) && raw.at > 0) out.at = raw.at;
    if (isPlainObject(raw.on)) {
      for (const [id, on] of Object.entries(raw.on)) if (typeof on === 'boolean') out.on[id] = on;
    }
    if (isPlainObject(raw.cfg)) {
      for (const [id, cfg] of Object.entries(raw.cfg)) if (isPlainObject(cfg)) out.cfg[id] = cfg;
    }
    return out;
  }

  function readState() {
    try { return normalizeState(JSON.parse(localStorage.getItem(STORE_KEY) || 'null')); }
    catch { return emptyState(); }
  }

  function writeState() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
    catch { /* storage blocked: the choice lasts for this page */ }
  }

  function commit() {
    state.at = Date.now();
    writeState();
    scheduleSync();
  }

  // ── Account sync ──
  function syncPayload() {
    const known = (id) => records.get(id)?.source === 'builtin';
    const on = {}, cfg = {};
    for (const [id, value] of Object.entries(state.on)) if (known(id)) on[id] = value;
    for (const [id, value] of Object.entries(state.cfg)) if (known(id) && !records.get(id).meta.local) cfg[id] = value;
    return JSON.stringify({ v: 1, at: state.at, on, cfg });
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(pushRemote, 1200);
  }

  function pushRemote() {
    const socket = getApp()?.socket;
    // Until the server's copy has been read, a push could replace newer
    // choices made on another device.
    if (!socket?.connected || !remoteKnown || !state.at) return;
    const value = syncPayload();
    if (value === lastSynced) return;
    if (value.length > SYNC_LIMIT) {
      warnOnce('sync', 'saving plugin settings to your account (they are too large, so they stay in this browser)');
      return;
    }
    socket.emit('set-preference', { key: PREF_KEY, value });
    lastSynced = value;
  }

  function onPreferences(prefs) {
    const value = prefs && typeof prefs[PREF_KEY] === 'string' ? prefs[PREF_KEY] : null;
    remoteKnown = true;
    if (!value) return void scheduleSync();
    let remote;
    try { remote = normalizeState(JSON.parse(value)); } catch { return void scheduleSync(); }
    lastSynced = value;
    if (remote.at <= state.at) {
      if (remote.at < state.at) scheduleSync();
      return;
    }
    // Local-only settings never travel, so the server's copy has none of them.
    for (const [id, rec] of records) if (rec.meta.local && state.cfg[id]) remote.cfg[id] = state.cfg[id];
    adopt(remote);
  }

  // Another device or tab changed the choices: switch plugins to match.
  function adopt(next) {
    const before = state;
    state = next;
    writeState();
    for (const rec of records.values()) {
      if (rec.source !== 'builtin') continue;
      const id = rec.meta.id;
      const want = isEnabled(id);
      const changed = JSON.stringify(before.cfg[id] || {}) !== JSON.stringify(state.cfg[id] || {});
      if (want && rec.running && changed) restart(rec);
      else request(rec, want);
    }
    refreshUI();
  }

  function onStorage(event) {
    if (event.key !== STORE_KEY) return;
    const next = readState();
    if (next.at !== state.at) adopt(next);
  }

  // ── Settings ──
  function clone(value) {
    return value && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
  }

  function coerce(schema, value) {
    switch (schema.type) {
      case 'boolean':
        return value === true || value === 'true';
      case 'number':
      case 'slider': {
        let n = typeof value === 'number' ? value : parseFloat(value);
        if (!Number.isFinite(n)) return schema.default;
        if (Number.isFinite(schema.min)) n = Math.max(schema.min, n);
        if (Number.isFinite(schema.max)) n = Math.min(schema.max, n);
        return n;
      }
      case 'select':
        return (schema.options || []).some(option => option.value === value) ? value : schema.default;
      case 'string':
        return String(value ?? '').slice(0, schema.maxLength || 4000);
      default:
        return value === undefined ? clone(schema.default) : value;
    }
  }

  function schemaOf(id) {
    return records.get(id)?.def?.settings || null;
  }

  function getSetting(id, key) {
    const schema = schemaOf(id)?.[key];
    if (!schema) return undefined;
    const stored = state.cfg[id]?.[key];
    // A copy, so a plugin that changes an object it read changes nothing
    // until it saves it back.
    return clone(stored === undefined ? schema.default : coerce(schema, stored));
  }

  function setSetting(id, key, value) {
    const rec = records.get(id);
    const schema = schemaOf(id)?.[key];
    if (!schema) return false;
    const next = coerce(schema, value);
    const cfg = state.cfg[id] || (state.cfg[id] = {});
    if (JSON.stringify(next) === JSON.stringify(schema.default)) delete cfg[key];
    else cfg[key] = clone(next);
    if (!Object.keys(cfg).length) delete state.cfg[id];
    commit();
    if (rec.running) {
      try { rec.def.onSettingsChange?.call(rec.def, key, next, rec.ctx); }
      catch (err) { warnOnce(id, 'onSettingsChange', err); }
    }
    return true;
  }

  function resetSettings(id) {
    const rec = records.get(id);
    if (!rec || !state.cfg[id]) return;
    delete state.cfg[id];
    commit();
    if (rec.running) restart(rec);
  }

  function settingsView(id, def) {
    const view = {};
    for (const key of Object.keys(def.settings || {})) {
      Object.defineProperty(view, key, {
        enumerable: true,
        get: () => getSetting(id, key),
        set: (value) => { setSetting(id, key, value); },
      });
    }
    return Object.freeze(view);
  }

  // ── Plugin context ──
  // What a plugin is handed. Whatever it registers here is undone on stop.
  function createContext(rec, def) {
    const id = rec.meta.id;
    const disposers = [];
    const own = (fn) => { disposers.push(fn); };
    const patch = (kind, obj, method, fn) => {
      const patcher = window.HavenApi?.Patcher;
      if (!patcher) return null;
      own(() => patcher.unpatchAll(`plugin:${id}`));
      return patcher[kind](`plugin:${id}`, obj, method, fn);
    };
    return {
      id,
      meta: rec.meta,
      settings: settingsView(id, def),
      get app() { return getApp(); },
      get socket() { return getApp()?.socket || null; },
      get api() { return window.HavenApi || null; },
      t: (key, fallback, vars) => tr(key, fallback ?? key, vars),
      log: (...args) => console.log(`[${id}]`, ...args),
      warn: (...args) => console.warn(`[${id}]`, ...args),
      toast: (message, type = 'info') => getApp()?._showToast?.(message, type),
      addStyle(css) {
        const el = document.createElement('style');
        el.dataset.havenPlugin = id;
        el.textContent = String(css || '');
        document.head.appendChild(el);
        own(() => el.remove());
        return el;
      },
      on(target, type, fn, options) {
        if (!target?.addEventListener) return;
        target.addEventListener(type, fn, options);
        own(() => target.removeEventListener(type, fn, options));
      },
      onSocket(event, fn) {
        const socket = getApp()?.socket;
        if (!socket) return;
        socket.on(event, fn);
        own(() => socket.off(event, fn));
      },
      setInterval(fn, ms) { const handle = setInterval(fn, ms); own(() => clearInterval(handle)); return handle; },
      setTimeout(fn, ms) { const handle = setTimeout(fn, ms); own(() => clearTimeout(handle)); return handle; },
      observe(target, options, fn) {
        if (!target || typeof MutationObserver !== 'function') return null;
        const observer = new MutationObserver(fn);
        observer.observe(target, options);
        own(() => observer.disconnect());
        return observer;
      },
      patch: {
        before: (obj, method, fn) => patch('before', obj, method, fn),
        after: (obj, method, fn) => patch('after', obj, method, fn),
        instead: (obj, method, fn) => patch('instead', obj, method, fn),
      },
      onDispose(fn) { if (typeof fn === 'function') own(fn); },
      _dispose() {
        while (disposers.length) {
          try { disposers.pop()(); } catch (err) { console.warn(`[${id}] cleanup failed`, err); }
        }
      },
    };
  }

  // ── Lifecycle ──
  function loadDef(rec) {
    if (rec.def) return Promise.resolve(rec.def);
    if (rec.source !== 'builtin') return Promise.reject(new Error(`${rec.meta.id} is not a built-in plugin`));
    rec.loading = rec.loading || Promise.resolve()
      .then(() => importer(PLUGIN_DIR + rec.meta.file))
      .then((mod) => {
        const def = mod && mod.default;
        if (!isPlainObject(def) || def.id !== rec.meta.id) throw new Error(`${rec.meta.file} does not export the ${rec.meta.id} plugin`);
        rec.def = def;
        return def;
      })
      .catch((err) => { rec.loading = null; throw err; });
    return rec.loading;
  }

  // Starts and stops run one after another per plugin, so a quick on-off-on
  // ends in the state that was asked for last.
  function request(rec, want) {
    rec.want = want;
    rec.queue = rec.queue
      .then(() => (rec.want !== want ? null : want ? startRecord(rec) : stopRecord(rec)))
      .catch((err) => console.error(`[Plugins] ${rec.meta.id}`, err));
    return rec.queue;
  }

  function restart(rec) {
    rec.queue = rec.queue.then(() => stopRecord(rec)).then(() => (rec.want ? startRecord(rec) : null))
      .catch((err) => console.error(`[Plugins] ${rec.meta.id}`, err));
    return rec.queue;
  }

  async function startRecord(rec) {
    if (rec.running || suppressed()) return;
    let def;
    try { def = await loadDef(rec); }
    catch (err) {
      rec.error = err?.message || String(err);
      console.error(`[Plugins] ${rec.meta.id} could not be loaded`, err);
      return;
    }
    if (!rec.want) return;
    const ctx = createContext(rec, def);
    rec.ctx = ctx;
    try {
      if (def.styles) ctx.addStyle(def.styles);
      await def.start?.call(def, ctx);
      attachHooks(rec, def, ctx);
      rec.running = true;
      rec.error = null;
    } catch (err) {
      console.error(`[Plugins] ${rec.meta.id} failed to start`, err);
      detachHooks(rec.meta.id);
      ctx._dispose();
      rec.ctx = null;
      rec.error = err?.message || String(err);
    }
  }

  async function stopRecord(rec) {
    if (!rec.running) return;
    rec.running = false;
    const { def, ctx } = rec;
    detachHooks(rec.meta.id);
    try { await def?.stop?.call(def, ctx); }
    catch (err) { console.error(`[Plugins] ${rec.meta.id} failed to stop cleanly`, err); }
    ctx?._dispose();
    rec.ctx = null;
  }

  const orderOf = (id) => [...records.keys()].indexOf(id);

  function attachHooks(rec, def, ctx) {
    const id = rec.meta.id;
    for (const [field, name] of Object.entries(HOOKS)) {
      if (typeof def[field] !== 'function') continue;
      hooks[name].push({ id, fn: def[field].bind(def), ctx });
      hooks[name].sort((a, b) => orderOf(a.id) - orderOf(b.id));
    }
    for (const [event, fn] of Object.entries(isPlainObject(def.socket) ? def.socket : {})) {
      if (typeof fn !== 'function') continue;
      ctx.onSocket(event, (data) => {
        try { fn.call(def, data, ctx); } catch (err) { warnOnce(id, `socket ${event}`, err); }
      });
    }
    for (const cmd of Array.isArray(def.commands) ? def.commands : []) {
      const name = String(cmd?.name || '').toLowerCase();
      if (!COMMAND_NAME.test(name) || typeof cmd.execute !== 'function') {
        console.warn(`[Plugins] ${id} has a command that cannot be used: ${name || '(no name)'}`);
        continue;
      }
      if (commands.has(name) || isCoreCommand(name)) {
        console.warn(`[Plugins] /${name} from ${id} is already taken`);
        continue;
      }
      commands.set(name, { id, def, ctx, cmd });
    }
    syncSlashCommands();
  }

  function detachHooks(id) {
    for (const list of Object.values(hooks)) {
      for (let i = list.length - 1; i >= 0; i--) if (list[i].id === id) list.splice(i, 1);
    }
    let changed = false;
    for (const [name, entry] of commands) if (entry.id === id) { commands.delete(name); changed = true; }
    if (changed) syncSlashCommands();
  }

  function isCoreCommand(name) {
    const list = getApp()?.slashCommands;
    return Array.isArray(list) && list.some(c => c && !c.plugin && String(c.cmd || '').toLowerCase() === name);
  }

  // The / menu lists plugin commands next to Haven's own while they are on.
  function syncSlashCommands() {
    const list = getApp()?.slashCommands;
    if (!Array.isArray(list)) return;
    for (let i = list.length - 1; i >= 0; i--) if (list[i]?.plugin) list.splice(i, 1);
    for (const [name, entry] of commands) {
      list.push({ cmd: name, args: String(entry.cmd.args || ''), desc: String(entry.cmd.description || ''), plugin: entry.id });
    }
  }

  function isEnabled(id) {
    const rec = records.get(id);
    if (!rec) return false;
    if (rec.source === 'server') return !!rec.adapter?.isEnabled?.();
    return typeof state.on[id] === 'boolean' ? state.on[id] : !!rec.meta.enabledByDefault;
  }

  function setEnabled(id, on) {
    const rec = records.get(id);
    if (!rec) return Promise.resolve(false);
    if (rec.source === 'server') {
      return Promise.resolve(on ? rec.adapter.enable() : rec.adapter.disable())
        .then(() => { refreshUI(); return isEnabled(id) === !!on; });
    }
    // Safe mode starts nothing, but a plugin can still be switched off.
    if (on && suppressed()) return Promise.resolve(false);
    state.on[id] = !!on;
    commit();
    refreshUI();
    return request(rec, !!on).then(() => { refreshUI(); return rec.running === !!on; });
  }

  // ── Hooks the app calls ──
  // Each returns at once when no plugin that is on uses it.

  function runChain(list, msg) {
    return list.slice().reduce((pending, hook) => pending.then(async (cancelled) => {
      if (cancelled) return true;
      try {
        const result = await hook.fn(msg, hook.ctx);
        if (result === false || (result && result.cancel)) return true;
      } catch (err) {
        console.error(`[Plugins] ${hook.id} failed while preparing a message`, err);
      }
      if (typeof msg.content !== 'string') msg.content = String(msg.content ?? '');
      return false;
    }), Promise.resolve(false));
  }

  // Every box that sends text (_pluginSendPass): plugin slash commands, then
  // each plugin's changes to the text. Resolves null (nothing to do),
  // { cancel, handled } or { content }.
  function beforeSend(info) {
    if (!commands.size && !hooks.send.length) return null;
    return (async () => {
      const msg = { content: String(info?.content ?? ''), channel: info?.channel || null };
      const match = /^\/([a-z0-9][\w-]*)(?:\s+([\s\S]*))?$/i.exec(msg.content.trim());
      // A bot command that loaded after the plugin started keeps its name.
      const name = match && match[1].toLowerCase();
      const entry = name && !isCoreCommand(name) ? commands.get(name) : null;
      if (entry) {
        let out;
        try { out = await entry.cmd.execute.call(entry.def, (match[2] || '').trim(), entry.ctx, msg); }
        catch (err) {
          console.error(`[Plugins] /${match[1]} failed`, err);
          entry.ctx.toast(tr('settings.plugins_section.command_failed', '/{{name}} did not work: {{error}}', { name: match[1], error: err?.message || err }), 'error');
          return { cancel: true, handled: true };
        }
        const text = typeof out === 'string' ? out : (out && typeof out.content === 'string' ? out.content : '');
        if (!text.trim()) return { cancel: true, handled: true };
        msg.content = text;
      }
      if (await runChain(hooks.send, msg)) return { cancel: true };
      return { content: msg.content, handled: !!entry };
    })();
  }

  function beforeEdit(info) {
    if (!hooks.edit.length) return null;
    const msg = { content: String(info?.content ?? ''), channel: info?.channel || null, messageId: info?.messageId ?? null };
    return runChain(hooks.edit, msg).then(cancelled => (cancelled ? { cancel: true } : { content: msg.content }));
  }

  function renderMessage(el, msg) {
    if (!hooks.render.length || !el) return;
    for (const hook of hooks.render) {
      try { hook.fn(el, msg || {}, hook.ctx); } catch (err) { warnOnce(hook.id, 'renderMessage', err); }
    }
  }

  function menuItems(kind, target) {
    const list = kind === 'user' ? hooks.userMenu : kind === 'message' ? hooks.messageMenu : null;
    if (!list || !list.length) return [];
    const items = [];
    for (const hook of list) {
      let offered;
      try { offered = hook.fn(target, hook.ctx); } catch (err) { warnOnce(hook.id, `${kind}Menu`, err); continue; }
      for (const item of Array.isArray(offered) ? offered : []) {
        if (!item || typeof item.label !== 'string' || typeof item.action !== 'function') continue;
        items.push({ label: item.label, icon: String(item.icon || ''), danger: !!item.danger, action: item.action, plugin: hook.id });
      }
    }
    return items;
  }

  // Buttons for a context menu, styled by the caller's classes. Labels go in
  // as text, never as markup.
  function menuButtons(kind, target, { className = '', dangerClass = 'danger', onPick } = {}) {
    return menuItems(kind, target).map((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = [className, item.danger ? dangerClass : ''].filter(Boolean).join(' ');
      btn.dataset.plugin = item.plugin;
      if (item.icon) btn.append(`${item.icon} `);
      const label = document.createElement('span');
      label.textContent = item.label;
      btn.append(label);
      btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onPick?.();
        try { item.action(target); } catch (err) { console.error(`[Plugins] ${item.plugin} menu action failed`, err); }
      });
      return btn;
    });
  }

  function allowTyping(channel) {
    if (!hooks.typing.length) return true;
    const info = { channel, dm: !!getApp()?.channels?.find?.(c => c.code === channel)?.is_dm };
    for (const hook of hooks.typing) {
      try { if (hook.fn(info, hook.ctx) === false) return false; } catch (err) { warnOnce(hook.id, 'onTyping', err); }
    }
    return true;
  }

  function transformFiles(files) {
    const list = Array.from(files || []).filter(Boolean);
    if (!hooks.file.length) return list;
    return list.map((file) => hooks.file.reduce((current, hook) => {
      try {
        const next = hook.fn(current, hook.ctx);
        return next && typeof next.size === 'number' && typeof next.name === 'string' ? next : current;
      } catch (err) {
        warnOnce(hook.id, 'transformFile', err);
        return current;
      }
    }, file));
  }

  // ── Server plugins (plugin-loader.js) ──
  // Each: { file, meta, isEnabled(), isSuppressed(), enable(), disable() }.
  function registerServerPlugins(entries) {
    for (const [id, rec] of [...records]) if (rec.source === 'server') records.delete(id);
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry?.file || records.has(entry.file)) continue;
      const meta = Object.freeze({
        id: entry.file,
        name: entry.meta?.name || entry.file.replace(/\.plugin\.js$/, ''),
        description: entry.meta?.description || '',
        authors: entry.meta?.author ? [entry.meta.author] : [],
        version: entry.meta?.version || '',
        tags: Object.freeze([]),
      });
      records.set(entry.file, newRecord(meta, 'server', entry));
    }
    refreshUI();
  }

  // ── Settings view ──
  function list() {
    return [...records.values()].map((rec) => {
      const { meta } = rec;
      const builtin = rec.source === 'builtin';
      return {
        id: meta.id,
        name: builtin ? tr(`plugins.${meta.id}.name`, meta.name) : meta.name,
        description: builtin ? tr(`plugins.${meta.id}.description`, meta.description) : meta.description,
        authors: [...(meta.authors || [])],
        version: meta.version || '',
        tags: [...(meta.tags || [])],
        source: rec.source,
        enabled: isEnabled(meta.id),
        running: builtin ? rec.running : isEnabled(meta.id),
        hasSettings: builtin && !!meta.settings,
        local: !!meta.local,
        suppressed: builtin ? suppressed() : !!rec.adapter?.isSuppressed?.(),
        error: rec.error,
      };
    });
  }

  // The form for one plugin: its settings with their current values.
  function describeSettings(id) {
    const rec = records.get(id);
    if (!rec || rec.source !== 'builtin') return Promise.resolve([]);
    return loadDef(rec).then(def => Object.entries(def.settings || {})
      .filter(([, schema]) => schema && schema.type !== 'json' && !schema.hidden)
      .map(([key, schema]) => ({ key, ...schema, value: getSetting(id, key) })));
  }

  const viewApi = {
    list, setEnabled, describeSettings, getSetting, setSetting, resetSettings,
    suppressed, t: tr,
  };

  function mountUI(container) {
    if (!container) return Promise.resolve();
    uiContainer = container;
    if (ui) { ui.render(container, viewApi); return Promise.resolve(); }
    uiLoading = uiLoading || importer(PLUGIN_DIR + 'settings-ui.js')
      .then((mod) => { ui = mod.default; })
      .catch((err) => { uiLoading = null; throw err; });
    return uiLoading
      .then(() => ui.render(uiContainer, viewApi))
      .catch((err) => {
        console.error('[Plugins] the plugin list could not be loaded', err);
        container.textContent = tr('settings.plugins_section.list_failed', 'The plugin list could not be loaded. Refresh to try again.');
      });
  }

  function refreshUI() {
    if (ui && uiContainer?.isConnected) {
      try { ui.render(uiContainer, viewApi); } catch (err) { console.error('[Plugins] could not redraw the plugin list', err); }
    }
  }

  // The list's code loads the first time Settings shows it.
  function watchForList() {
    const el = document.getElementById('plugin-list');
    if (!el) return;
    if (typeof IntersectionObserver !== 'function') return void mountUI(el);
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      mountUI(el);
    });
    observer.observe(el);
  }

  // ── Boot ──
  let booted = false;
  function boot() {
    if (booted) return;
    booted = true;
    const app = getApp();
    if (app?.socket) {
      app.socket.on('preferences', onPreferences);
      app.socket.on('connect', () => { if (remoteKnown) scheduleSync(); });
      if (app._prefsReceived) onPreferences(app._userPrefs);
    }
    window.addEventListener?.('storage', onStorage);
    watchForList();
    if (suppressed()) return;
    const wanted = [...records.values()].filter(rec => rec.source === 'builtin' && isEnabled(rec.meta.id));
    for (const rec of wanted) loadDef(rec).catch(() => { /* reported when it starts */ });
    for (const rec of wanted) request(rec, true);
  }

  document.addEventListener('haven:app-ready', boot, { once: true });
  if (getApp()) boot();

  return Object.freeze({
    catalog: CATALOG,
    list,
    isEnabled,
    setEnabled,
    getSetting,
    setSetting,
    resetSettings,
    describeSettings,
    registerServerPlugins,
    mountUI,
    refreshUI,
    // Hooks for the app (see the top of this file).
    beforeSend,
    beforeEdit,
    renderMessage,
    menuItems,
    menuButtons,
    allowTyping,
    transformFiles,
    // Tests load plugin modules without a browser's import().
    configure(options = {}) {
      if (typeof options.importer === 'function') importer = options.importer;
    },
    isRunning: (id) => !!records.get(id)?.running,
  });
})();
