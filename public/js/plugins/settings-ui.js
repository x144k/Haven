// The plugin list in Settings > Plugins & Themes: a search box, an
// All / On / Off filter, and a card for each plugin with its switch and, when
// it has any, a button that opens its settings. plugin-runtime.js loads this
// module the first time the list scrolls into view, and calls render() again
// whenever a plugin changes. Everything is built from DOM nodes and text, so
// no plugin name or description is ever read as markup.

const views = new WeakMap(); // container -> { api, root, search, filters, count, grid, query, filter }
const FILTERS = ['all', 'enabled', 'disabled'];

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key in node && !key.includes('-')) node[key] = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  node.append(...children.flat().filter(child => child != null && child !== false));
  return node;
}

function filterLabel(api, filter) {
  if (filter === 'enabled') return api.t('settings.plugins_section.filter_enabled', 'On');
  if (filter === 'disabled') return api.t('settings.plugins_section.filter_disabled', 'Off');
  return api.t('settings.plugins_section.filter_all', 'All');
}

function build(container, api) {
  const view = { api, query: '', filter: 'all' };
  const placeholder = api.t('settings.plugins_section.search_placeholder', 'Search plugins');
  view.search = h('input', {
    type: 'search', class: 'hp-search', placeholder, 'aria-label': placeholder, spellcheck: false,
    oninput: () => { view.query = view.search.value; draw(view); },
  });
  view.filters = FILTERS.map(filter => h('button', {
    type: 'button', class: 'hp-filter', role: 'radio', 'data-filter': filter,
    onclick: () => { view.filter = filter; draw(view); },
  }));
  view.count = h('div', { class: 'hp-count', 'aria-live': 'polite' });
  view.grid = h('div', { class: 'hp-grid' });
  view.root = h('div', { class: 'hp-root' },
    h('div', { class: 'hp-toolbar' }, view.search, h('div', { class: 'hp-filters', role: 'radiogroup' }, view.filters)),
    view.count,
    view.grid);
  container.replaceChildren(view.root);
  return view;
}

function matches(item, query, filter) {
  if (filter === 'enabled' && !item.enabled) return false;
  if (filter === 'disabled' && item.enabled) return false;
  if (!query) return true;
  return [item.name, item.description, item.id, ...item.tags, ...item.authors]
    .join(' ').toLowerCase().includes(query);
}

function draw(view) {
  const { api, grid } = view;
  const items = api.list();
  const query = view.query.trim().toLowerCase();
  const shown = items.filter(item => matches(item, query, view.filter));

  for (const button of view.filters) {
    const on = button.dataset.filter === view.filter;
    button.textContent = filterLabel(api, button.dataset.filter);
    button.setAttribute('aria-checked', String(on));
  }
  view.count.textContent = api.t('settings.plugins_section.count', '{{on}} of {{total}} plugins on', {
    on: items.filter(item => item.enabled).length, total: items.length,
  });

  // A switch flipped from the keyboard keeps focus after the redraw.
  const active = document.activeElement;
  const focusId = active && grid.contains(active) ? active.closest('[data-plugin]')?.dataset.plugin : null;
  const focusRole = focusId ? active.dataset.role : null;

  grid.replaceChildren(...shown.map(item => card(view, item)));
  if (!shown.length) grid.append(h('p', { class: 'plugin-empty', text: api.t('settings.plugins_section.no_match', 'No plugins match.') }));

  if (focusId && focusRole) {
    for (const node of grid.querySelectorAll(`[data-role="${focusRole}"]`)) {
      if (node.closest('[data-plugin]')?.dataset.plugin === focusId) { node.focus(); break; }
    }
  }
}

function card(view, item) {
  const { api } = view;
  const toggle = h('input', {
    type: 'checkbox', checked: item.enabled, disabled: item.suppressed && !item.enabled,
    'data-role': 'toggle',
    'aria-label': api.t('settings.plugins_section.toggle_label', 'Turn {{name}} on or off', { name: item.name }),
    onchange: () => { api.setEnabled(item.id, toggle.checked); },
  });
  const settingsLabel = api.t('settings.plugins_section.settings_btn', 'Settings');
  const gear = item.hasSettings ? h('button', {
    type: 'button', class: 'hp-gear', title: settingsLabel, 'aria-label': `${settingsLabel}: ${item.name}`,
    'data-role': 'settings', text: '⚙', onclick: () => openSettings(api, item),
  }) : null;

  const badges = [];
  if (item.source === 'server') {
    badges.push(h('span', {
      class: 'hp-badge', text: api.t('settings.plugins_section.server_badge', 'Server'),
      title: api.t('settings.plugins_section.server_badge_title', 'Added to this server by an admin'),
    }));
  }
  if (item.local) {
    badges.push(h('span', {
      class: 'hp-badge', text: api.t('settings.plugins_section.local_badge', 'This browser'),
      title: api.t('settings.plugins_section.local_badge_title', 'What it keeps stays in this browser and is not saved to your account'),
    }));
  }

  const meta = [];
  if (item.authors.length) meta.push(api.t('settings.plugins_section.by_authors', 'by {{authors}}', { authors: item.authors.join(', ') }));
  if (item.version) meta.push(`v${item.version}`);
  if (item.suppressed && item.enabled) meta.push(api.t('settings.plugins_section.suppressed_safe_mode', 'suppressed in Safe Mode'));

  return h('div', { class: `hp-card${item.enabled ? ' hp-on' : ''}`, 'data-plugin': item.id },
    h('div', { class: 'hp-card-head' },
      h('div', { class: 'hp-card-name', text: item.name, title: item.name }),
      badges,
      h('span', { class: 'hp-spacer' }),
      gear,
      h('label', { class: 'plugin-toggle' }, toggle, h('span', { class: 'plugin-toggle-slider' }))),
    item.description ? h('div', { class: 'hp-card-desc', text: item.description, title: item.description }) : null,
    meta.length ? h('div', { class: 'hp-card-meta', text: meta.join(' • ') }) : null,
    item.error ? h('div', { class: 'hp-card-error', text: api.t('settings.plugins_section.start_failed', 'Could not start: {{error}}', { error: item.error }) }) : null);
}

// ── Settings dialog ──
let openDialog = null;

function openSettings(api, item) {
  openDialog?.close();
  const body = h('div', { class: 'hp-form' }, h('p', { class: 'muted-text', text: api.t('modals.common.loading', 'Loading…') }));
  const returnFocus = document.activeElement;
  const fill = () => api.describeSettings(item.id).then((fields) => {
    body.replaceChildren(...(fields.length
      ? fields.map(field => fieldRow(api, item.id, field))
      : [h('p', { class: 'muted-text', text: api.t('settings.plugins_section.no_settings', 'This plugin has no settings.') })]));
  }).catch((err) => {
    body.replaceChildren(h('p', { class: 'hp-card-error', text: String(err?.message || err) }));
  });

  const overlay = h('div', { class: 'modal-overlay hp-overlay', style: 'display:flex' });
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    if (openDialog?.overlay === overlay) openDialog = null;
    if (returnFocus?.isConnected) returnFocus.focus();
  };
  const onKey = (event) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    close();
  };
  const dialog = h('div', { class: 'modal hp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': item.name },
    h('h3', { class: 'hp-modal-title', text: item.name }),
    item.description ? h('p', { class: 'muted-text hp-modal-desc', text: item.description }) : null,
    body,
    h('div', { class: 'modal-actions hp-modal-actions' },
      h('button', {
        type: 'button', class: 'btn-sm', text: api.t('settings.plugins_section.reset_settings', 'Reset to defaults'),
        onclick: () => { api.resetSettings(item.id); fill(); },
      }),
      h('button', { type: 'button', class: 'btn-sm btn-accent', text: api.t('modals.common.done', 'Done'), onclick: close })));
  overlay.append(dialog);
  overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.append(overlay);
  openDialog = { overlay, close };
  fill().then(() => (body.querySelector('input, textarea, select') || dialog.querySelector('.btn-accent'))?.focus());
}

function fieldRow(api, id, field) {
  const fieldId = `hp-${id}-${field.key}`;
  // A translation can name the setting; the plugin's English is the fallback.
  const label = api.t(`plugins.${id}.settings.${field.key}`, field.label || field.key);
  const note = field.description ? api.t(`plugins.${id}.settings.${field.key}_note`, field.description) : '';
  const save = (value) => api.setSetting(id, field.key, value);
  let control;
  let inline = false;

  switch (field.type) {
    case 'boolean': {
      inline = true;
      const input = h('input', { type: 'checkbox', id: fieldId, checked: !!field.value, onchange: () => save(input.checked) });
      control = h('label', { class: 'plugin-toggle' }, input, h('span', { class: 'plugin-toggle-slider' }));
      break;
    }
    case 'select': {
      const select = h('select', { id: fieldId, class: 'modal-input hp-input', onchange: () => save(select.value) },
        (field.options || []).map(option => h('option', { value: option.value, text: option.label ?? String(option.value) })));
      select.value = field.value;
      control = select;
      break;
    }
    case 'number': {
      inline = true;
      const input = h('input', {
        type: 'number', id: fieldId, class: 'settings-number-input',
        min: field.min, max: field.max, step: field.step ?? 1, value: field.value,
        onchange: () => { save(input.value); input.value = api.getSetting(id, field.key); },
      });
      control = input;
      break;
    }
    case 'slider': {
      const min = field.min ?? 0, max = field.max ?? 100;
      const shown = (value) => (field.unit ? `${value}${field.unit}` : String(value));
      const output = h('output', { class: 'hp-slider-value', for: fieldId, text: shown(field.value) });
      const input = h('input', {
        type: 'range', id: fieldId, min, max, step: field.step ?? 1, value: field.value,
        oninput: () => { output.textContent = shown(input.value); },
        onchange: () => save(Number(input.value)),
      });
      control = h('div', { class: 'hp-slider' }, input, output);
      break;
    }
    default: { // string
      const input = h(field.multiline ? 'textarea' : 'input', {
        id: fieldId, class: 'modal-input hp-input', placeholder: field.placeholder || '',
        maxLength: field.maxLength || 4000, spellcheck: false,
      });
      if (field.multiline) input.rows = field.rows || 5;
      else input.type = 'text';
      input.value = field.value ?? '';
      let timer = null;
      input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => save(input.value), 400); });
      input.addEventListener('change', () => { clearTimeout(timer); save(input.value); });
      control = input;
    }
  }

  return h('div', { class: `hp-row${inline ? ' hp-row-inline' : ''}` },
    h('div', { class: 'hp-row-text' },
      h('label', { class: 'hp-row-label', htmlFor: fieldId, text: label }),
      note ? h('div', { class: 'hp-row-note', text: note }) : null),
    control);
}

export default {
  render(container, api) {
    let view = views.get(container);
    if (!view || !container.contains(view.root)) {
      view = build(container, api);
      views.set(container, view);
    }
    view.api = api;
    draw(view);
  },
};
