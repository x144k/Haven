// Channel categories in the sidebar (#5756): headers that read as buttons,
// dark while open and lit while collapsed; an optional short name or emoji
// shown when a category is collapsed; and an admin option that lays the
// category headers out as a grid of tabs above their channels. Right-click
// or long-press a header to mute or unmute its channels for yourself.
//
// Server settings: category_layout ('list' or 'tabs') and
// category_short_names (JSON, lowercase category name to short name).

const SHORT_MAX = 12;

export default {

// The person's own choice in Settings, Layout wins; otherwise the server's
// (#5767).
_categoryLayout() {
  let mine = '';
  try { mine = localStorage.getItem('haven_category_layout') || ''; } catch { /* storage blocked: follow the server */ }
  if (mine === 'tabs' || mine === 'list') return mine;
  return this.serverSettings?.category_layout === 'tabs' ? 'tabs' : 'list';
},

_setupCategoryLayoutPicker() {
  const select = document.getElementById('category-layout-select');
  if (!select) return;
  try { select.value = localStorage.getItem('haven_category_layout') || ''; } catch { select.value = ''; } // storage blocked: show the default
  select.addEventListener('change', () => {
    try {
      if (select.value) localStorage.setItem('haven_category_layout', select.value);
      else localStorage.removeItem('haven_category_layout');
    } catch (err) {
      console.warn('[Categories] could not save the layout choice', err);
    }
    this._renderChannels?.();
  });
},

_categoryShortNames() {
  try {
    const map = JSON.parse(this.serverSettings?.category_short_names || '{}');
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  } catch {
    return {}; // a broken value just means no short names
  }
},

// In tab mode every category header goes into one wrapping grid, placed
// where the first category starts; their channels follow in order below.
_categoryHeaderHolder(list) {
  if (this._categoryLayout() !== 'tabs') return list;
  let holder = list.querySelector(':scope > .category-tabs');
  if (!holder) {
    holder = document.createElement('div');
    holder.className = 'category-tabs';
    list.appendChild(holder);
  }
  return holder;
},

// Look and label for a header, called when it is drawn and on every toggle.
_decorateCategoryLabel(label, cat, collapsed) {
  label.classList.add('cat-pill');
  label.classList.toggle('cat-collapsed', !!collapsed);
  const nameEl = label.querySelector('.cat-name') || [...label.children].find(c => c.tagName === 'SPAN' && !c.classList.contains('cat-collapse-arrow') && !c.classList.contains('channel-badge'));
  if (!nameEl) return;
  nameEl.classList.add('cat-name');
  const short = this._categoryShortNames()[cat.toLowerCase()];
  // The glitch effect remembers the text it scrambles; a new name replaces
  // that memory so the effect does not bring the other name back (#5761).
  if (nameEl._scrambleInterval) { clearInterval(nameEl._scrambleInterval); nameEl._scrambleInterval = null; }
  nameEl._scrambling = false;
  nameEl.classList.remove('scrambling');
  delete nameEl.dataset.originalText;
  nameEl.textContent = collapsed && short ? short : cat;
  label.title = collapsed && short ? cat : '';
  if (!label.dataset.catMenu) {
    label.dataset.catMenu = '1';
    // A long press opens it too, as on messages (app-mobile.js): iOS sends
    // no contextmenu for one, and Android's cancels the timer if it comes
    // first.
    let timer = null;
    let start = null;
    let opened = false;
    const cancel = () => { clearTimeout(timer); timer = null; };
    label.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      cancel();
      this._showCategoryMenu(e, cat);
    });
    label.addEventListener('touchstart', (e) => {
      cancel();
      opened = false;
      if (e.touches.length !== 1) return;
      start = { clientX: e.touches[0].clientX, clientY: e.touches[0].clientY };
      timer = setTimeout(() => {
        timer = null;
        opened = true;
        this._showCategoryMenu(start, cat);
      }, 550);
    }, { passive: true });
    label.addEventListener('touchmove', (e) => {
      if (!timer) return;
      const p = e.touches[0];
      if (Math.hypot(p.clientX - start.clientX, p.clientY - start.clientY) > 10) cancel();
    }, { passive: true });
    label.addEventListener('touchcancel', cancel, { passive: true });
    // The tap the finger leaves behind must neither fold the category nor
    // close the menu it opened.
    label.addEventListener('touchend', (e) => {
      cancel();
      if (opened && e.cancelable) e.preventDefault();
      opened = false;
    });
  }
},

// The menu on a header: mute or unmute the category for yourself, and its
// short name for whoever manages the server.
_showCategoryMenu(e, cat) {
  // One menu at a time, as for channels and DMs (#5744).
  this._closeChannelCtxMenu?.();
  this._closeDmCtxMenu?.();
  document.getElementById('category-menu')?.remove();
  const item = (act, label) => `<button class="channel-ctx-item" data-act="${act}">${this._escapeHtml(label)}</button>`;
  const items = [];
  if (this.user?.isAdmin || this._hasPerm?.('manage_server')) items.push(item('short', `✏️ ${t('channels.category_short_title', { name: cat })}`), '<hr class="channel-ctx-sep">');
  items.push(this._categoryMuted(cat) ? item('unmute', `🔔 ${t('channels.unmute_category')}`) : item('mute', `🔕 ${t('channels.mute_category')}`));
  const menu = document.createElement('div');
  menu.id = 'category-menu';
  menu.className = 'channel-ctx-menu';
  menu.innerHTML = items.join('');
  menu.style.left = e.clientX + 'px';
  menu.style.top = e.clientY + 'px';
  document.body.appendChild(menu);
  const r = menu.getBoundingClientRect();
  if (r.right > window.innerWidth) menu.style.left = (window.innerWidth - r.width - 8) + 'px';
  if (r.bottom > window.innerHeight) menu.style.top = (window.innerHeight - r.height - 8) + 'px';
  // A click or right-click anywhere else closes it, so opening a channel or
  // DM menu does too.
  const close = () => {
    menu.remove();
    document.removeEventListener('click', onDoc, true);
    document.removeEventListener('contextmenu', onDoc, true);
  };
  const onDoc = (ev) => { if (!menu.contains(ev.target)) close(); };
  setTimeout(() => {
    document.addEventListener('click', onDoc, true);
    document.addEventListener('contextmenu', onDoc, true);
  }, 0);
  menu.addEventListener('click', (ev) => {
    const act = ev.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    close();
    if (act === 'short') this._editCategoryShortName(cat);
    else this._setCategoryMuted(cat, act === 'mute');
  });
},

// Every channel in a category, grouped by name regardless of case as the
// sidebar does: its channels and their sub-channels. Channels you hid are
// included, since hiding one takes it off the sidebar but does not quiet it.
_categoryChannelCodes(cat) {
  const key = String(cat).toLowerCase();
  const channels = (this.channels || []).filter(c => !c.is_dm);
  const tops = channels.filter(c => !c.parent_channel_id && (c.category || '').toLowerCase() === key);
  const ids = new Set(tops.map(c => c.id));
  return [...tops, ...channels.filter(c => ids.has(c.parent_channel_id))].map(c => c.code);
},

_categoryMuted(cat) {
  const codes = this._categoryChannelCodes(cat);
  const muted = new Set(this._mutedChannelList());
  return codes.length > 0 && codes.every(c => muted.has(c));
},

// Mutes or unmutes each channel in the category now, as its own menu would.
// A category is only a name on each channel, so one added to it later
// keeps its own setting.
_setCategoryMuted(cat, muted) {
  const was = new Set(this._mutedChannelList());
  for (const code of this._categoryChannelCodes(cat)) if (was.has(code) !== muted) this._setChannelMuted(code, muted);
  this._showToast(t(muted ? 'channels.category_muted' : 'channels.category_unmuted', { name: cat }), 'success');
  this._renderChannels();
},

async _editCategoryShortName(cat) {
  const names = this._categoryShortNames();
  const key = cat.toLowerCase();
  const value = await this._showPromptModal(t('channels.category_short_title', { name: cat }), t('channels.category_short_hint'), names[key] || '');
  if (value === null || value === undefined) return;
  const short = String(value).trim().slice(0, SHORT_MAX);
  if (short) names[key] = short;
  else delete names[key];
  this.socket.emit('update-server-setting', { key: 'category_short_names', value: JSON.stringify(names) });
},

};
