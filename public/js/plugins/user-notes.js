// User Notes: a private note on any member. Right-click them and pick Add
// note; a 📝 then sits by their name on their messages, and hovering it shows
// the note. Notes stay in this browser and are never sent anywhere.

const MAX_NOTE = 500;

function noteFor(ctx, userId) {
  return (ctx.settings.notes || {})[userId] || '';
}

function decorate(el, ctx) {
  const author = el.querySelector?.('.message-author');
  if (!author) return;
  el.querySelector('.hp-note')?.remove();
  const note = noteFor(ctx, el.dataset.userId);
  if (!note) return;
  const badge = document.createElement('span');
  badge.className = 'hp-note';
  badge.textContent = '📝';
  badge.title = note;
  badge.setAttribute('aria-label', ctx.t('plugins.UserNotes.badge', 'Your note: {{note}}', { note }));
  author.after(badge);
}

function decorateAll(ctx) {
  for (const el of document.querySelectorAll('[data-msg-id][data-user-id]')) decorate(el, ctx);
}

async function edit(target, ctx) {
  const current = noteFor(ctx, target.id);
  const value = await ctx.app?._showPromptModal?.(
    ctx.t('plugins.UserNotes.title', 'Note on {{name}}', { name: target.username || '' }),
    ctx.t('plugins.UserNotes.hint', 'Only you can see this note. Leave it empty to delete it.'),
    current);
  if (value == null) return;
  const notes = ctx.settings.notes || {};
  const text = String(value).trim().slice(0, MAX_NOTE);
  if (text) notes[target.id] = text;
  else delete notes[target.id];
  ctx.settings.notes = notes;
  decorateAll(ctx);
}

export default {
  id: 'UserNotes',
  settings: {
    notes: { type: 'json', default: {} },
  },
  styles: `
    .hp-note { margin-left: 0.25rem; font-size: 0.75em; cursor: help; opacity: 0.85; }
  `,
  start: decorateAll,
  stop() {
    for (const el of document.querySelectorAll('.hp-note')) el.remove();
  },
  renderMessage(el, msg, ctx) { decorate(el, ctx); },
  userMenu(target, ctx) {
    if (target.id == null) return [];
    const has = !!noteFor(ctx, target.id);
    return [{
      icon: '📝',
      label: has ? ctx.t('plugins.UserNotes.edit', 'Edit note') : ctx.t('plugins.UserNotes.add', 'Add note'),
      action: () => edit(target, ctx),
    }];
  },
};
