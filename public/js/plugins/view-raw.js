// View Raw: "View raw" and "Copy raw text" in a message's right-click menu,
// to see a message exactly as it was typed, formatting marks and all.

let dialog = null;

function close() {
  dialog?.remove();
  dialog = null;
}

function copy(text, ctx) {
  const done = () => ctx.toast(ctx.t('plugins.ViewRaw.copied', 'Copied the raw text'), 'success');
  const fallback = () => ctx.app?._copyTextFallback?.(text, done);
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done).catch(fallback);
  else fallback();
}

function show(target, ctx) {
  close();
  const text = String(target.content || '');
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay hp-overlay';
  overlay.style.display = 'flex';
  const box = document.createElement('div');
  box.className = 'modal hp-raw-modal';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  const title = document.createElement('h3');
  title.textContent = ctx.t('plugins.ViewRaw.title', 'Raw message');
  const meta = document.createElement('p');
  meta.className = 'muted-text hp-raw-meta';
  meta.textContent = [target.username, target.id ? `#${target.id}` : ''].filter(Boolean).join(' · ');
  const pre = document.createElement('pre');
  pre.className = 'hp-raw';
  pre.textContent = text;
  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn-sm';
  copyBtn.textContent = ctx.t('plugins.ViewRaw.copy', 'Copy raw text');
  copyBtn.addEventListener('click', () => copy(text, ctx));
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'btn-sm btn-accent';
  closeBtn.textContent = ctx.t('modals.common.close', 'Close');
  closeBtn.addEventListener('click', close);
  actions.append(copyBtn, closeBtn);
  box.setAttribute('aria-label', title.textContent);
  box.append(title, meta, pre, actions);
  overlay.append(box);
  overlay.addEventListener('mousedown', (event) => { if (event.target === overlay) close(); });
  overlay.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } });
  document.body.append(overlay);
  dialog = overlay;
  closeBtn.focus();
}

export default {
  id: 'ViewRaw',
  styles: `
    .hp-raw-modal { width: min(40rem, calc(100vw - 2rem)); max-width: none; resize: none; }
    .hp-raw-meta { margin: 0 0 0.5rem; font-size: 0.75rem; }
    .hp-raw {
      margin: 0; padding: 0.625rem; max-height: 60vh; overflow: auto;
      background: var(--bg-tertiary); border: 1px solid var(--border); border-radius: 0.375rem;
      font-family: var(--font-mono); font-size: 0.8125rem; white-space: pre-wrap; word-break: break-word; user-select: text;
    }
    .hp-raw-modal .modal-actions { margin-top: 0.75rem; }
  `,
  stop: close,
  messageMenu(target, ctx) {
    if (!target.content) return [];
    return [
      { icon: '📄', label: ctx.t('plugins.ViewRaw.view', 'View raw'), action: () => show(target, ctx) },
      { icon: '📋', label: ctx.t('plugins.ViewRaw.copy', 'Copy raw text'), action: () => copy(target.content, ctx) },
    ];
  },
};
