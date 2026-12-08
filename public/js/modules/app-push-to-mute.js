// Push to mute from Haven Desktop: hold a key and the mic goes quiet until it
// comes up. People bind it to a game's own push to talk key, so Haven stays
// on an open mic for friends and goes silent while they talk in the game.
// Desktop calls _pushToMute(true / false) on press and release; the mute
// rules themselves are in push-to-mute-state.js.
//
// Push to talk in a browser is here too: hold a key while Haven is in front
// and the mic is open until it comes up. Haven Desktop has its own push to
// talk key, which works with Haven in the background as well.

import { createPushToMute } from './push-to-mute-state.js?v=4.24.5';

// Keys that only change other keys, as Haven Desktop's recorder names them,
// and AltGr, which is what the right Alt reports on keyboards that have one.
const MODIFIERS = ['Control', 'Alt', 'AltGraph', 'Shift', 'Meta'];

export default {

// The state for the voice session in progress. A held key from an earlier
// session (left voice, or moved to another channel) is dropped, so its
// release can never unmute a session it did not mute.
_pushToMuteCurrent() {
  if (!this._ptm) this._ptm = createPushToMute();
  const session = this.voice ? this.voice._voiceSessionGeneration : null;
  if (this._ptmSession !== session) {
    this._ptm.reset();
    this._ptmSession = session;
  }
  return this._ptm;
},

_pushToMuteHeld() {
  return !!(this.voice && this.voice.inVoice) && this._pushToMuteCurrent().isHeld();
},

/** The user's own mute, which is what comes back when the key is released. */
_micUserMuted() {
  return this._pushToMuteCurrent().userMuted(this.voice && this.voice.isMuted);
},

/** Hold (true) or release (false) push to mute. */
_pushToMute(held) {
  const voice = this.voice;
  const inVoice = !!(voice && voice.inVoice);
  const ptm = this._pushToMuteCurrent();
  if (held) {
    if (!inVoice) return;
    if (ptm.press(voice.isMuted)) this._setMicMuted(true);
  } else {
    if (!ptm.isHeld()) return;
    if (!inVoice) { ptm.reset(); return; }
    const outcome = ptm.release({ isMuted: voice.isMuted, isDeafened: voice.isDeafened });
    if (outcome === 'unmute') this._setMicMuted(false);
    // Deafened while the key was down: the mic stays muted with the deafen,
    // and undeafening gives it back, as if the deafen had muted it.
    else if (outcome === 'stay-deafened') this._mutedByDeafen = true;
  }
  this._syncMuteDeafenButtons();
  this._updateVoiceBar();
},

/**
 * A mute toggle (mute button, push to talk) while push to mute is held only
 * changes what comes back on release. Returns true when it was taken here.
 */
_pushToMuteTakesToggle() {
  if (!this._pushToMuteHeld()) return false;
  this._pushToMuteCurrent().toggle();
  this._syncMuteDeafenButtons();
  this._updateVoiceBar();
  return true;
},

// Mutes or unmutes the mic the way the mute button does: the tracks, the
// cue tone and the mute state everyone in the channel sees, which is also
// what push to talk sends on each press.
_setMicMuted(muted) {
  if (!!this.voice.isMuted === muted) return;
  const now = this.voice.toggleMute();
  this.notifications.playDirect(now ? 'mute_on' : 'mute_off');
  if (this.voice.currentChannel) {
    this.socket.emit('voice-mute-state', { code: this.voice.currentChannel, muted: now });
  }
},

// ── Push to talk in a browser ──

/** This browser's push to talk key, as a KeyboardEvent code, or '' for none. */
_pttKey() {
  if (window.havenDesktop?.shortcuts) return '';
  try { return localStorage.getItem('haven_ptt_key') || ''; } catch { return ''; }
},

// Wires the push to talk key and its row in Settings, Voice & Video. Haven
// Desktop has its own key (Settings, Shortcuts), so the row is hidden there
// and no key is read.
_bindPushToTalk() {
  const setting = document.getElementById('ptt-setting');
  if (window.havenDesktop?.shortcuts) {
    if (setting) setting.style.display = 'none';
    return;
  }
  document.addEventListener('keydown', (e) => {
    // A recording left waiting when Settings closed (the row is off screen)
    // ends at the next key, which is then the page's. That is done here,
    // ahead of the recorder's own listener, so a push to talk key talks.
    if (this._pttRecording && !setting.getClientRects().length) this._pttRecording();
    const key = this._pttKey();
    if (!key || e.code !== key || !this.voice?.inVoice || this._pttRecording || this._recordingHotkeyFor) return;
    // The held key's repeats stay out of the page wherever the focus has
    // gone meanwhile, as a channel switch puts it in the message box.
    if (this._pttHeld === e.code) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // In a text box a key is left to the box unless it is a modifier or an
    // F key, which type nothing. A slider, checkbox or button takes no
    // text, and a list would jump to an item (a mic, say), so the key talks
    // there. With Ctrl, Cmd or Alt held, a key is a shortcut.
    const ae = document.activeElement;
    const typing = !MODIFIERS.includes(e.key) && !/^F\d+$/.test(e.key);
    const textBox = ae?.tagName === 'TEXTAREA' || ae?.isContentEditable ||
      (ae?.tagName === 'INPUT' && !/^(range|checkbox|radio|button|submit|reset|color|file|image)$/.test(ae.type));
    if (typing && textBox) return;
    if ((e.ctrlKey || e.metaKey || e.altKey) && !MODIFIERS.includes(e.key)) return;
    // Kept from the browser and from the page's other keys (typing starts in
    // the message box, soundboard hotkeys).
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat || this._pttHeld) return;
    // Deafened or listening only, the mic stays muted.
    if (this.voice.isDeafened || this.voice.isListenerOnly) return;
    this._pttHeld = e.code;
    this._setMicMuted(false);
    this._syncMuteDeafenButtons();
    this._updateVoiceBar();
  }, true);
  // Muted again when the key comes up, or when Haven is left for another
  // window or tab, which then gets the key's release.
  document.addEventListener('keyup', (e) => {
    // On a Mac a key let go while Cmd is down sends no keyup, so Cmd coming
    // up mutes too.
    if (this._pttHeld && e.key === 'Meta' && e.code !== this._pttHeld) { this._pttRelease(); return; }
    if (!this._pttHeld || e.code !== this._pttHeld) return;
    e.preventDefault();
    this._pttRelease();
  }, true);
  window.addEventListener('blur', () => this._pttRelease());
  document.addEventListener('visibilitychange', () => { if (document.hidden) this._pttRelease(); });
  this._bindPttRecorder(setting);
},

/** Push to talk let go: the mic is muted again. */
_pttRelease() {
  if (!this._pttHeld) return;
  this._pttHeld = null;
  this._pttMute();
},

// Mutes the mic in a call, for push to talk. While deafened the deafen has
// muted it already, and undeafening then leaves it muted, not open.
_pttMute() {
  const voice = this.voice;
  if (!voice?.inVoice) return;
  if (voice.isDeafened) this._mutedByDeafen = false;
  this._setMicMuted(true);
  this._syncMuteDeafenButtons();
  this._updateVoiceBar();
},

// Change records the next key pressed. As in Haven Desktop's recorder, a
// modifier alone counts once it comes up with no other key pressed; held
// with another key, only that key is kept, as push to talk is one key here.
// Escape or Change again cancels, and Clear removes the key. While
// recording, _pttRecording holds what cancels it. The key is matched by
// its place on the keyboard (KeyboardEvent.code, which names it as on US
// QWERTY), so the row shows the character it typed when recorded.
_bindPttRecorder(setting) {
  const keyEl = document.getElementById('ptt-key');
  const recordBtn = document.getElementById('ptt-record-btn');
  const clearBtn = document.getElementById('ptt-clear-btn');
  if (!setting || !keyEl || !recordBtn || !clearBtn) return;
  const show = () => {
    const key = this._pttKey();
    let label = '';
    try { label = localStorage.getItem('haven_ptt_key_label') || ''; } catch { /* storage blocked (private mode): the code is shown */ }
    keyEl.textContent = key ? label || key.replace(/^(Key|Digit)/, '') : t('settings.desktop_shortcuts_section.not_set');
  };
  show();
  recordBtn.addEventListener('click', () => {
    if (this._pttRecording) { this._pttRecording(); return; }
    let lone = null;
    const stop = (code, label = code) => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('keyup', onKeyUp, true);
      this._pttRecording = null;
      recordBtn.textContent = t('settings.desktop_shortcuts_section.change_btn');
      keyEl.classList.remove('recording-label');
      if (code) {
        try {
          localStorage.setItem('haven_ptt_key', code);
          localStorage.setItem('haven_ptt_key_label', label);
        } catch { /* storage blocked (private mode): nothing is remembered, nothing else breaks */ }
        // Set in a call, the key takes over at once: muted until it is held.
        this._pttMute();
      }
      show();
    };
    const onKeyDown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') stop();
      else if (MODIFIERS.includes(e.key)) lone = e.code;
      // A Mac reports Caps Lock going down when it locks and up when it
      // unlocks, not when it is let go, so it cannot be held to talk there.
      else if (e.code === 'CapsLock' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || '')) return;
      // Space types a blank and the number pad's digits match the top row's,
      // so those keep their code as the label.
      else stop(e.code, e.key.trim().length === 1 && !e.code.startsWith('Numpad') ? e.key.toUpperCase() : e.code);
    };
    const onKeyUp = (e) => { if (e.code === lone) stop(e.code); };
    this._pttRecording = () => stop();
    recordBtn.textContent = t('platform.shortcuts.press_key');
    keyEl.classList.add('recording-label');
    keyEl.textContent = '…';
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
  });
  clearBtn.addEventListener('click', () => {
    this._pttRecording?.();
    try {
      localStorage.removeItem('haven_ptt_key');
      localStorage.removeItem('haven_ptt_key_label');
    } catch { /* storage blocked (private mode): nothing was remembered */ }
    show();
  });
},

};
