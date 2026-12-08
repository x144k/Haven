'use strict';
// Push to talk in a browser: hold a key while Haven is in front and the mic
// is open until the key comes up, through the mute button's own path (the
// tracks, the tone, the mute state the channel sees). The key is picked in
// Settings, Voice & Video, kept per browser, and joining starts muted while
// one is set. Haven Desktop has its own push to talk key, so none of this
// acts there. Also Ctrl or Cmd+Shift+M and +D, which mute and deafen in a
// call, as in Discord.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const load = async (file) => (await import(pathToFileURL(path.join(root, 'public', 'js', 'modules', file)).href)).default;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const en = JSON.parse(read('public/locales/en.json'));
const english = (key) => { const v = key.split('.').reduce((o, k) => o?.[k], en); return typeof v === 'string' ? v : key; };
// Unknown methods are no-ops, as everywhere in these client tests.
const loose = { get: (o, k) => (k in o ? o[k] : () => {}) };

const setPlatform = (platform) => Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true, writable: true });
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

test.afterEach(() => {
  for (const name of ['localStorage', 'window', 't', 'document']) delete global[name];
  Object.defineProperty(globalThis, 'navigator', realNavigator);
});

function node(props = {}) {
  return {
    style: {}, on: {}, textContent: '', tagName: 'DIV', isContentEditable: false,
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    addEventListener(type, fn) { (this.on[type] ||= []).push(fn); },
    getClientRects() { return this.style.display === 'none' ? [] : [1]; },
    contains: () => false, matches: () => false, querySelector: () => null, remove() {}, focus() {},
    ...props,
  };
}

// The page with the push to talk row, a call in progress (or not) and the
// key stored in this browser. Returns the app and ways to press keys.
async function page({ store = {}, desktop = false, inVoice = true, muted = true, deafened = false, listenerOnly = false, ...state } = {}) {
  const els = {};
  const byId = (id) => (els[id] ||= node({ id }));
  const listeners = { keydown: [], keyup: [], visibilitychange: [] };
  const windowListeners = { blur: [] };
  global.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  global.window = {
    addEventListener: (type, fn) => (windowListeners[type] ||= []).push(fn),
    ...(desktop && { havenDesktop: { shortcuts: {} } }),
  };
  global.t = english;
  global.document = {
    activeElement: node({ tagName: 'BODY' }),
    hidden: false,
    getElementById: byId,
    addEventListener: (type, fn, capturing) => (listeners[type] ||= []).push({ fn, capturing: capturing === true }),
    removeEventListener: (type, fn, capturing) => {
      listeners[type] = (listeners[type] || []).filter(l => !(l.fn === fn && l.capturing === (capturing === true)));
    },
  };
  const track = { enabled: !muted };
  const voice = {
    isMuted: muted, isDeafened: deafened, inVoice, currentChannel: inVoice ? 'abc' : null,
    isListenerOnly: listenerOnly, _voiceSessionGeneration: 1,
    toggleMute() {
      if (this.isListenerOnly) { this.isMuted = true; return true; }
      this.isMuted = !this.isMuted;
      track.enabled = !this.isMuted;
      return this.isMuted;
    },
    toggleDeafen() { this.isDeafened = !this.isDeafened; return this.isDeafened; },
  };
  const emitted = [];
  const sounds = [];
  let synced = 0;
  const app = new Proxy({
    ...(await load('app-push-to-mute.js')),
    ...(await load('app-voice.js')),
    voice, track, emitted, sounds,
    socket: { emit: (name, data) => emitted.push([name, data]) },
    notifications: { playDirect: (tone) => sounds.push(tone) },
    _syncMuteDeafenButtons: () => { synced++; },
    _updateVoiceBar() {},
    _ptm: null,
    _ptmSession: null,
    _pttHeld: null,
    _pttRecording: null,
    _recordingHotkeyFor: null,
    _mutedByDeafen: false,
    ...state,
  }, loose);
  app._bindPushToTalk();
  // Sends a key event through the page's document listeners, capture phase
  // first. Says whether the key was kept from the browser and from the
  // page's other keys.
  const send = (type, ev) => {
    let prevented = false;
    let stopped = false;
    const e = { type, key: '', code: '', preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; }, ...ev };
    // As in a browser, a listener removed meanwhile is not called.
    for (const l of [...listeners[type]].sort((a, b) => b.capturing - a.capturing)) if (listeners[type].includes(l)) l.fn(e);
    return { prevented, stopped };
  };
  const down = (code, ev = {}) => send('keydown', { code, key: code.replace(/^(Key|Digit)/, '').toLowerCase(), ...ev });
  const up = (code, ev = {}) => send('keyup', { code, key: code.replace(/^(Key|Digit)/, '').toLowerCase(), ...ev });
  const blur = () => windowListeners.blur.forEach(fn => fn());
  const hide = () => { document.hidden = true; listeners.visibilitychange.forEach(({ fn }) => fn()); };
  const mutes = () => emitted.filter(([name]) => name === 'voice-mute-state').map(([, d]) => d.muted);
  return { app, voice, track, els, store, sounds, listeners, down, up, blur, hide, mutes, synced: () => synced };
}

const V = { haven_ptt_key: 'KeyV' };

test('holding the key opens the mic and letting go mutes it again, as the mute button does', async () => {
  const p = await page({ store: { ...V } });
  assert.deepEqual(p.down('KeyV'), { prevented: true, stopped: true });
  assert.equal(p.voice.isMuted, false);
  assert.equal(p.track.enabled, true);
  // The held key repeats: kept from the page, and nothing more is sent.
  assert.deepEqual(p.down('KeyV', { repeat: true }), { prevented: true, stopped: true });
  assert.deepEqual(p.mutes(), [false]);
  assert.equal(p.up('KeyV').prevented, true);
  assert.equal(p.voice.isMuted, true);
  assert.equal(p.track.enabled, false);
  assert.deepEqual(p.mutes(), [false, true], 'one mute state each way');
  assert.deepEqual(p.sounds, ['mute_off', 'mute_on']);
  assert.equal(p.synced(), 2, 'the mute buttons follow');
  // A second press talks again.
  p.down('KeyV');
  assert.equal(p.voice.isMuted, false);
});

test('leaving Haven for another window or tab while the key is down mutes again', async () => {
  const p = await page({ store: { ...V } });
  p.down('KeyV');
  p.blur();
  assert.equal(p.voice.isMuted, true);
  // The release that comes back later changes nothing.
  p.up('KeyV');
  assert.deepEqual(p.mutes(), [false, true]);
  p.down('KeyV');
  assert.equal(p.voice.isMuted, false);
  p.hide();
  assert.equal(p.voice.isMuted, true);
  assert.deepEqual(p.mutes(), [false, true, false, true]);
});

test('a key typed into a box, or pressed with Ctrl, Cmd or Alt, is left to the page', async () => {
  for (const box of [{ tagName: 'INPUT' }, { tagName: 'INPUT', type: 'text' }, { tagName: 'INPUT', type: 'password' }, { tagName: 'TEXTAREA' }, { tagName: 'DIV', isContentEditable: true }]) {
    const p = await page({ store: { ...V } });
    document.activeElement = node(box);
    assert.deepEqual(p.down('KeyV'), { prevented: false, stopped: false }, box.type || box.tagName);
    assert.equal(p.voice.isMuted, true);
  }
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
    const p = await page({ store: { ...V } });
    assert.equal(p.down('KeyV', { [mod]: true }).prevented, false, mod);
    assert.equal(p.voice.isMuted, true);
  }
  // Shift is not a shortcut, so the key still talks with it.
  const shifted = await page({ store: { ...V } });
  shifted.down('KeyV', { shiftKey: true, key: 'V' });
  assert.equal(shifted.voice.isMuted, false);
  // The release counts wherever the focus has gone meanwhile.
  const moved = await page({ store: { ...V } });
  moved.down('KeyV');
  document.activeElement = node({ tagName: 'TEXTAREA' });
  moved.up('KeyV');
  assert.equal(moved.voice.isMuted, true);
});

test('a slider, checkbox, button or list in focus takes no text, so the key talks there', async () => {
  // A volume slider in the call, a switch in Settings, and the call's mic
  // list, which a letter would move to another mic.
  for (const box of [{ tagName: 'INPUT', type: 'range' }, { tagName: 'INPUT', type: 'checkbox' }, { tagName: 'INPUT', type: 'button' }, { tagName: 'SELECT' }]) {
    const p = await page({ store: { ...V } });
    document.activeElement = node(box);
    assert.deepEqual(p.down('KeyV'), { prevented: true, stopped: true }, box.type || box.tagName);
    assert.equal(p.voice.isMuted, false, box.type || box.tagName);
    p.up('KeyV');
    assert.equal(p.voice.isMuted, true);
  }
});

test('on a Mac a key let go while Cmd is down sends no keyup, so Cmd coming up mutes', async () => {
  const p = await page({ store: { ...V } });
  p.down('KeyV');
  p.down('MetaLeft', { key: 'Meta', metaKey: true });
  // V comes up here, unseen.
  assert.equal(p.up('MetaLeft', { key: 'Meta' }).prevented, false, 'Cmd is not the key');
  assert.equal(p.voice.isMuted, true);
  assert.deepEqual(p.mutes(), [false, true]);
  // The next press talks again rather than counting as a repeat.
  p.down('KeyV');
  assert.equal(p.voice.isMuted, false);
  // Cmd as the key itself comes up as usual.
  const cmd = await page({ store: { haven_ptt_key: 'MetaRight' } });
  cmd.down('MetaRight', { key: 'Meta', metaKey: true });
  assert.equal(cmd.up('MetaRight', { key: 'Meta' }).prevented, true);
  assert.equal(cmd.voice.isMuted, true);
  assert.deepEqual(cmd.mutes(), [false, true]);
});

test('the held key\'s repeats stay out of a text box the focus moves to, as on a channel switch', async () => {
  const p = await page({ store: { ...V } });
  p.down('KeyV');
  document.activeElement = node({ tagName: 'TEXTAREA' });
  assert.deepEqual(p.down('KeyV', { repeat: true }), { prevented: true, stopped: true });
  assert.equal(p.voice.isMuted, false);
  assert.deepEqual(p.mutes(), [false]);
  p.up('KeyV');
  assert.equal(p.voice.isMuted, true);
  // Once it is up, the key types in the box again.
  assert.deepEqual(p.down('KeyV'), { prevented: false, stopped: false });
  assert.equal(p.voice.isMuted, true);
});

test('a modifier can be the key', async () => {
  const p = await page({ store: { haven_ptt_key: 'ControlLeft' } });
  p.down('ControlLeft', { key: 'Control', ctrlKey: true });
  assert.equal(p.voice.isMuted, false);
  p.up('ControlLeft', { key: 'Control' });
  assert.equal(p.voice.isMuted, true);
});

test('in a text box a modifier or an F key still talks, as it types nothing, and a key that types stays text', async () => {
  for (const [code, ev] of [
    ['ControlRight', { key: 'Control', ctrlKey: true }],
    ['ShiftLeft', { key: 'Shift', shiftKey: true }],
    ['F8', { key: 'F8' }],
    ['F13', { key: 'F13' }],
  ]) {
    for (const box of [{ tagName: 'TEXTAREA' }, { tagName: 'INPUT' }, { tagName: 'DIV', isContentEditable: true }]) {
      const p = await page({ store: { haven_ptt_key: code } });
      document.activeElement = node(box);
      assert.deepEqual(p.down(code, ev), { prevented: true, stopped: true }, `${code} in ${box.tagName}`);
      assert.equal(p.voice.isMuted, false, `${code} in ${box.tagName}`);
      p.up(code, { key: ev.key });
      assert.equal(p.voice.isMuted, true);
    }
  }
  for (const [code, ev] of [['KeyV', { key: 'v' }], ['Space', { key: ' ' }], ['Enter', { key: 'Enter' }], ['KeyF', { key: 'f' }]]) {
    const p = await page({ store: { haven_ptt_key: code } });
    document.activeElement = node({ tagName: 'TEXTAREA' });
    assert.deepEqual(p.down(code, ev), { prevented: false, stopped: false }, code);
    assert.equal(p.voice.isMuted, true, code);
  }
});

test('the right Alt of an AltGr keyboard can be recorded and held, though it comes with Ctrl and Alt', async () => {
  const p = await page();
  p.els['ptt-record-btn'].on.click[0]();
  // Windows sends a left Ctrl ahead of AltGr.
  p.down('ControlLeft', { key: 'Control', ctrlKey: true });
  p.down('AltRight', { key: 'AltGraph', ctrlKey: true, altKey: true });
  assert.equal(p.store.haven_ptt_key, undefined, 'not yet: it may be the start of a combination');
  p.up('ControlLeft', { key: 'Control', altKey: true });
  p.up('AltRight', { key: 'AltGraph' });
  assert.equal(p.store.haven_ptt_key, 'AltRight');
  assert.equal(p.els['ptt-key'].textContent, 'AltRight');
  p.down('ControlLeft', { key: 'Control', ctrlKey: true });
  assert.equal(p.voice.isMuted, true, 'the left Ctrl is not the key');
  assert.equal(p.down('AltRight', { key: 'AltGraph', ctrlKey: true, altKey: true }).prevented, true);
  assert.equal(p.voice.isMuted, false);
  p.up('AltRight', { key: 'AltGraph' });
  assert.equal(p.voice.isMuted, true);
});

test('out of a call, with no key set or with another key, nothing happens and the key is the page\'s', async () => {
  for (const [name, opts, code] of [
    ['out of a call', { store: { ...V }, inVoice: false }, 'KeyV'],
    ['no key set', {}, 'KeyV'],
    ['another key', { store: { ...V } }, 'KeyB'],
  ]) {
    const p = await page(opts);
    assert.deepEqual(p.down(code), { prevented: false, stopped: false }, name);
    p.up(code);
    assert.deepEqual(p.mutes(), [], name);
    assert.equal(p.voice.isMuted, true, name);
  }
});

test('deafened or listening only, the key is taken but the mic stays muted', async () => {
  for (const opts of [{ deafened: true }, { listenerOnly: true }]) {
    const p = await page({ store: { ...V }, ...opts });
    assert.equal(p.down('KeyV').prevented, true);
    p.up('KeyV');
    assert.equal(p.voice.isMuted, true);
    assert.deepEqual(p.mutes(), []);
    assert.deepEqual(p.sounds, []);
  }
});

test('deafened while the key is down, undeafening leaves the mic muted', async () => {
  const p = await page({ store: { ...V } });
  p.down('KeyV');
  assert.equal(p.voice.isMuted, false);
  p.app._toggleDeafen();
  assert.equal(p.voice.isMuted, true, 'the deafen mutes the mic');
  p.up('KeyV');
  p.app._toggleDeafen();
  assert.equal(p.voice.isDeafened, false);
  assert.equal(p.voice.isMuted, true, 'the key is up, so the mic is not opened again');
  assert.equal(p.track.enabled, false);
});

test('a key let go after leaving the call changes nothing', async () => {
  const p = await page({ store: { ...V } });
  p.down('KeyV');
  p.voice.inVoice = false;
  p.voice.currentChannel = null;
  p.up('KeyV');
  assert.deepEqual(p.mutes(), [false]);
  assert.equal(p.voice.isMuted, false, 'the next join decides the mute');
});

test('while a soundboard hotkey is being recorded the key does not talk', async () => {
  const p = await page({ store: { ...V }, _recordingHotkeyFor: 'airhorn' });
  assert.equal(p.down('KeyV').prevented, false);
  assert.equal(p.voice.isMuted, true);
});

test('in Haven Desktop, which has its own push to talk key, the row is hidden and no key is read', async () => {
  const p = await page({ store: { ...V }, desktop: true });
  assert.equal(p.els['ptt-setting'].style.display, 'none');
  assert.equal(p.app._pttKey(), '');
  assert.deepEqual(p.down('KeyV'), { prevented: false, stopped: false });
  assert.equal(p.voice.isMuted, true);
});

// ── The row in Settings, Voice & Video ──

test('Change records the next key, shows it and keeps it in this browser', async () => {
  const p = await page();
  const { 'ptt-key': key, 'ptt-record-btn': change } = p.els;
  assert.equal(key.textContent, 'Not set');
  change.on.click[0]();
  assert.equal(change.textContent, 'Press key…');
  assert.equal(key.textContent, '…');
  assert.deepEqual(p.down('Backquote', { key: '`' }), { prevented: true, stopped: true });
  assert.equal(p.store.haven_ptt_key, 'Backquote');
  assert.equal(key.textContent, '`');
  assert.equal(change.textContent, 'Change');
  // Recording is over: the next key is the page's again.
  assert.deepEqual(p.down('KeyB'), { prevented: false, stopped: false });
  for (const [code, ev, shown] of [
    ['KeyV', { key: 'v' }, 'V'],
    ['Digit5', { key: '5' }, '5'],
    // Space types a blank, the number pad's 5 is not the top row's, and an
    // F key has its name.
    ['Space', { key: ' ' }, 'Space'],
    ['Numpad5', { key: '5' }, 'Numpad5'],
    ['F8', { key: 'F8' }, 'F8'],
  ]) {
    change.on.click[0]();
    p.down(code, ev);
    assert.equal(key.textContent, shown, code);
    assert.equal(p.store.haven_ptt_key, code);
  }
});

test('the row names the key as this keyboard layout does, while the key is matched by its place', async () => {
  // A on a French AZERTY keyboard sits where Q is on US QWERTY.
  const p = await page();
  p.els['ptt-record-btn'].on.click[0]();
  p.down('KeyQ', { key: 'a' });
  assert.equal(p.store.haven_ptt_key, 'KeyQ');
  assert.equal(p.els['ptt-key'].textContent, 'A');
  // So it reads the same after a reload, and the key talks.
  const again = await page({ store: p.store });
  assert.equal(again.els['ptt-key'].textContent, 'A');
  again.down('KeyQ', { key: 'a' });
  assert.equal(again.voice.isMuted, false);
  again.up('KeyQ', { key: 'a' });
  // M on AZERTY, where US QWERTY has the semicolon.
  again.els['ptt-record-btn'].on.click[0]();
  again.down('Semicolon', { key: 'm' });
  assert.equal(again.els['ptt-key'].textContent, 'M');
  // Clear forgets both.
  again.els['ptt-clear-btn'].on.click[0]();
  assert.deepEqual(again.store, {});
  assert.equal(again.els['ptt-key'].textContent, 'Not set');
});

test('a modifier alone is recorded when it comes up, and a modifier held with a key records the key', async () => {
  const p = await page();
  const change = p.els['ptt-record-btn'];
  change.on.click[0]();
  p.down('ControlLeft', { key: 'Control', ctrlKey: true });
  assert.equal(p.store.haven_ptt_key, undefined, 'not yet: it may be the start of a combination');
  p.up('ControlLeft', { key: 'Control' });
  assert.equal(p.store.haven_ptt_key, 'ControlLeft');
  change.on.click[0]();
  p.down('ShiftLeft', { key: 'Shift', shiftKey: true });
  p.down('KeyT', { key: 'T', shiftKey: true });
  p.up('ShiftLeft', { key: 'Shift' });
  assert.equal(p.store.haven_ptt_key, 'KeyT');
});

test('on a Mac Caps Lock is not recorded, as it reports locking and unlocking rather than the key going down and up', async () => {
  setPlatform('MacIntel');
  const p = await page();
  p.els['ptt-record-btn'].on.click[0]();
  assert.deepEqual(p.down('CapsLock', { key: 'CapsLock' }), { prevented: true, stopped: true });
  assert.equal(p.store.haven_ptt_key, undefined);
  assert.equal(p.els['ptt-key'].textContent, '…', 'still waiting for a key');
  p.down('KeyV');
  assert.equal(p.store.haven_ptt_key, 'KeyV');
  // Elsewhere it comes down and up with the key, so it can be the key.
  setPlatform('Win32');
  const win = await page();
  win.els['ptt-record-btn'].on.click[0]();
  win.down('CapsLock', { key: 'CapsLock' });
  assert.equal(win.store.haven_ptt_key, 'CapsLock');
});

test('Escape or Change again cancels, a closed Settings cancels, and Clear removes the key', async () => {
  const p = await page({ store: { ...V } });
  const { 'ptt-key': key, 'ptt-record-btn': change, 'ptt-clear-btn': clear, 'ptt-setting': setting } = p.els;
  assert.equal(key.textContent, 'V');
  change.on.click[0]();
  // Taken, so Escape does not also close Settings.
  assert.deepEqual(p.down('Escape', { key: 'Escape' }), { prevented: true, stopped: true });
  assert.equal(p.store.haven_ptt_key, 'KeyV');
  assert.equal(key.textContent, 'V');
  change.on.click[0]();
  change.on.click[0]();
  assert.equal(change.textContent, 'Change');
  assert.equal(p.down('KeyB').prevented, false);
  assert.equal(p.store.haven_ptt_key, 'KeyV');
  // Settings closed while waiting: the key goes to the page.
  change.on.click[0]();
  setting.style.display = 'none';
  assert.deepEqual(p.down('KeyB'), { prevented: false, stopped: false });
  assert.equal(p.store.haven_ptt_key, 'KeyV');
  assert.equal(p.app._pttRecording, null);
  setting.style.display = '';
  clear.on.click[0]();
  assert.equal('haven_ptt_key' in p.store, false);
  assert.equal(key.textContent, 'Not set');
});

test('Settings closed while Change waits, the push to talk key talks at its first press', async () => {
  const p = await page({ store: { ...V } });
  p.els['ptt-record-btn'].on.click[0]();
  p.els['ptt-setting'].style.display = 'none';
  assert.deepEqual(p.down('KeyV'), { prevented: true, stopped: true });
  assert.equal(p.voice.isMuted, false);
  assert.equal(p.app._pttRecording, null);
  assert.equal(p.store.haven_ptt_key, 'KeyV', 'not recorded as a new key');
  assert.equal(p.els['ptt-record-btn'].textContent, 'Change');
  p.up('KeyV');
  assert.equal(p.voice.isMuted, true);
});

test('a key set during a call takes over at once: an open mic is muted until the key is held', async () => {
  const p = await page({ muted: false });
  p.els['ptt-record-btn'].on.click[0]();
  p.down('KeyV');
  assert.equal(p.voice.isMuted, true);
  assert.equal(p.track.enabled, false);
  assert.deepEqual(p.mutes(), [true]);
  p.down('KeyV');
  assert.equal(p.voice.isMuted, false);
  // Out of a call nothing changes until the next join, which starts muted.
  const out = await page({ muted: false, inVoice: false });
  out.els['ptt-record-btn'].on.click[0]();
  out.down('KeyV');
  assert.equal(out.voice.isMuted, false);
  assert.deepEqual(out.mutes(), []);
  // Set while deafened over an open mic, undeafening leaves the mic muted.
  const deaf = await page({ muted: false });
  deaf.app._toggleDeafen();
  assert.equal(deaf.voice.isMuted, true);
  deaf.els['ptt-record-btn'].on.click[0]();
  deaf.down('KeyV');
  deaf.app._toggleDeafen();
  assert.equal(deaf.voice.isDeafened, false);
  assert.equal(deaf.voice.isMuted, true);
  // Clear leaves the mute as it is.
  deaf.els['ptt-clear-btn'].on.click[0]();
  assert.equal(deaf.voice.isMuted, true);
});

test('while recording, the key already set does not talk', async () => {
  const p = await page({ store: { ...V } });
  p.els['ptt-record-btn'].on.click[0]();
  p.down('KeyV');
  assert.equal(p.voice.isMuted, true);
  assert.equal(p.store.haven_ptt_key, 'KeyV');
});

// ── Joining a call ──

// A voice manager from voice.js with a stand-in microphone; havenDesktop is
// Haven Desktop's bridge, when given.
function voiceManager(store, havenDesktop) {
  const node = () => ({ connect() {}, disconnect() {}, gain: { value: 1, setTargetAtTime() {} }, frequencyBinCount: 8, getByteFrequencyData() {} });
  const track = () => ({ kind: 'audio', readyState: 'live', enabled: true, stop() { this.readyState = 'ended'; }, addEventListener() {} });
  const stream = (tracks) => ({ getTracks: () => tracks, getAudioTracks: () => tracks, getVideoTracks: () => [] });
  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 0; this.destination = node(); }
    addEventListener() {}
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamSource() { return node(); }
    createAnalyser() { return node(); }
    createGain() { return node(); }
    createMediaStreamDestination() { return Object.assign(node(), { stream: stream([track()]) }); }
  }
  const context = vm.createContext({
    module: { exports: {} },
    navigator: { userAgent: '', platform: '', maxTouchPoints: 0, mediaDevices: { getUserMedia: async () => stream([track()]), addEventListener() {} } },
    document: { getElementById: () => null },
    window: { AudioContext, addEventListener() {} },
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    console: { log() {}, warn() {}, error() {} },
    AudioContext,
    MediaStream: function MediaStream(t) { return stream(t || []); },
    setTimeout, clearTimeout, setInterval, clearInterval, Date, Promise,
    ...(havenDesktop && { havenDesktop }),
  });
  vm.runInContext(`${read('public/js/voice.js')}\nmodule.exports = VoiceManager;`, context, { filename: 'voice.js' });
  const voice = new context.module.exports({ connected: true, on() {}, emit() {} });
  voice._fetchIceServers = async () => {};
  voice._ensureStunProbed = () => {};
  voice._initRNNoise = async () => {};
  voice.getRelayClientInfo = () => ({});
  return voice;
}

test('joining starts muted while a push to talk key is set in a browser, and Haven Desktop goes by its own key', async () => {
  const joined = async (store, desktop) => {
    const voice = voiceManager(store, desktop);
    await voice.join('aaaaaaaa');
    const muted = voice.isMuted;
    voice.leave();
    return muted;
  };
  assert.equal(await joined({ ...V }), true);
  assert.equal(await joined({}), false);
  const desktop = (ptt) => ({ shortcuts: { getConfig: async () => ({ ptt }) } });
  assert.equal(await joined({ ...V }, desktop('')), false, 'a key left from a browser is not Desktop\'s');
  assert.equal(await joined({}, desktop('F8')), true);
});

// ── Ctrl+Shift+M and Ctrl+Shift+D ──

// The page-wide key handlers of app-ui.js, and a message that can be opened
// for editing. Returns whether a key was kept from the browser.
async function chrome({ inVoice = true, desktop = false, recording = null, sounds = {} } = {}) {
  const capture = [];
  const bubble = [];
  const created = [];
  global.localStorage = { getItem: () => null };
  global.window = desktop ? { havenDesktop: { shortcuts: {} } } : {};
  global.t = english;
  global.document = {
    activeElement: node({ tagName: 'TEXTAREA', id: 'message-input' }),
    documentElement: { hasAttribute: () => false },
    getElementById: (id) => node({ id }),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (type, fn, capturing) => { if (type === 'keydown') (capturing === true ? capture : bubble).push(fn); },
    // What a message edit builds: its box, drag bar and Save and Cancel row.
    createElement: (tag) => {
      const n = node({ tagName: tag.toUpperCase(), scrollHeight: 20, setAttribute() {}, querySelector: () => node() });
      created.push(n);
      return n;
    },
  };
  const calls = [];
  const app = new Proxy({
    ...(await load('app-ui.js')),
    ...(await load('app-message-content.js')),
    currentChannel: 'general',
    replyingTo: null,
    _shortcutsFocusBack: null,
    _recordingHotkeyFor: recording,
    _soundHotkeys: sounds,
    _buildHotkeyString: (await load('app-sounds.js'))._buildHotkeyString,
    voice: { inVoice },
    _toggleMute: () => calls.push('mute'),
    _toggleDeafen: () => calls.push('deafen'),
  }, loose);
  app._bindAppChrome();
  const press = (ev) => {
    let prevented = false;
    const e = { code: '', preventDefault: () => { prevented = true; }, stopPropagation() {}, ...ev };
    capture.forEach(fn => fn(e));
    bubble.forEach(fn => fn(e));
    return prevented;
  };
  // Opens a message for editing. Its box stops every key from going
  // further, so the handlers above never see a key typed there. Returns a
  // way to type into it.
  const edit = () => {
    const content = node({ innerHTML: '<p>hello</p>', appendChild() {} });
    app._startEditMessage({ dataset: { rawContent: 'hello' }, querySelector: () => content, classList: { add() {}, remove() {}, contains: () => false } }, 7);
    const box = created.find(n => n.tagName === 'TEXTAREA');
    return (ev) => {
      let prevented = false;
      const e = { code: '', preventDefault: () => { prevented = true; }, stopPropagation() {}, ...ev };
      box.on.keydown.forEach(fn => fn(e));
      return prevented;
    };
  };
  return { calls, press, edit };
}
const M = { key: 'M', code: 'KeyM', ctrlKey: true, shiftKey: true };
const D = { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true };

test('in a call Ctrl+Shift+M mutes and Ctrl+Shift+D deafens, from the message box, once per press', async () => {
  const { calls, press } = await chrome();
  assert.equal(press(M), true);
  assert.equal(press({ ...M, repeat: true }), true);
  assert.equal(press(D), true);
  // Cmd on a Mac, and a layout whose letters are not Latin.
  assert.equal(press({ ...M, ctrlKey: false, metaKey: true }), true);
  assert.equal(press({ ...D, key: 'В' }), true);
  assert.deepEqual(calls, ['mute', 'deafen', 'mute', 'deafen']);
});

test('out of a call, in Haven Desktop, without Shift, with AltGr or while a soundboard hotkey is recorded, they are left alone', async () => {
  for (const [name, opts, ev] of [
    ['out of a call', { inVoice: false }, M],
    ['Haven Desktop', { desktop: true }, D],
    ['without Shift', {}, { ...M, shiftKey: false, key: 'm' }],
    ['AltGr', {}, { ...D, altKey: true }],
    ['recording a soundboard hotkey', { recording: 'airhorn' }, M],
  ]) {
    const { calls, press } = await chrome(opts);
    assert.equal(press(ev), false, name);
    assert.deepEqual(calls, [], name);
  }
});

test('in a message being edited, whose box keeps its keys from the page, they still mute and deafen in a call', async () => {
  const { calls, edit } = await chrome();
  const type = edit();
  assert.equal(type(M), true);
  assert.equal(type({ ...M, repeat: true }), true);
  assert.equal(type(D), true);
  assert.deepEqual(calls, ['mute', 'deafen']);
  for (const [name, opts] of [
    ['out of a call', { inVoice: false }],
    ['Haven Desktop', { desktop: true }],
    ['bound to a soundboard sound', { sounds: { 'Ctrl+Shift+M': 'airhorn' } }],
  ]) {
    const r = await chrome(opts);
    assert.equal(r.edit()(M), false, name);
    assert.deepEqual(r.calls, [], name);
  }
});

test('a combination the member gave to a soundboard sound stays the sound\'s, and the other one still works', async () => {
  const { calls, press } = await chrome({ sounds: { 'Ctrl+Shift+M': 'airhorn' } });
  assert.equal(press(M), false);
  assert.equal(press(D), true);
  assert.deepEqual(calls, ['deafen']);
  // The soundboard does not tell Cmd from no modifier, so on a Mac a sound
  // on Shift+D is what Cmd+Shift+D plays; Ctrl+Shift+D still deafens.
  const mac = await chrome({ sounds: { 'Shift+D': 'drum' } });
  assert.equal(mac.press({ ...D, ctrlKey: false, metaKey: true }), false);
  assert.equal(mac.press(D), true);
  assert.deepEqual(mac.calls, ['deafen']);
});

test('the row sits in Settings, Voice & Video, with its labels, and the app wires it at start', () => {
  const html = read('public/app.html');
  const section = html.slice(html.indexOf('id="section-call-settings"'), html.indexOf('id="section-sounds"'));
  for (const id of ['ptt-setting', 'ptt-key', 'ptt-record-btn', 'ptt-clear-btn']) assert.match(section, new RegExp(`id="${id}"`), id);
  for (const key of ['ptt', 'ptt_hint']) assert.ok(en.settings.call[key], key);
  // The hint sits under the row, not squeezed beside the key and buttons,
  // and inside the block that Haven Desktop hides.
  const block = section.slice(section.indexOf('id="ptt-setting"'), section.indexOf('id="call-settings-page-panel"'));
  assert.match(block, /<\/div>\s*<\/div>\s*<small class="settings-hint"[^>]*data-i18n="settings\.call\.ptt_hint"[^>]*>[^<]*<\/small>\s*<\/div>\s*<div[^>]*$/);
  assert.match(read('public/js/modules/app-ui.js'), /this\._bindVoiceControls\(\);\n\s+this\._bindPushToTalk\(\);/);
  // The switch for the mute cue tones covers push to talk here too.
  assert.doesNotMatch(en.settings.sounds_section.voice_action_cues_hint, /Haven Desktop/);
  assert.match(html, /data-i18n="settings\.sounds_section\.voice_action_cues_hint">Play short cue tones when muting, unmuting, deafening, or using push-to-talk\.</);
});
