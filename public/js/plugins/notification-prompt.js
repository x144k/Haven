// Notification Prompt: in a browser, or in Haven added to a phone's home
// screen, nothing offers notifications until the member finds Push
// Notifications in Settings. This offers them once, in a bar under the
// channel header. Enable ticks that toggle and fires its change event, so
// the app's own handler asks for permission and subscribes (app-context.js)
// and the toggle shows the outcome. Either button ends the offer for this
// account on this device.

const storageKey = (userId) => `haven_push_prompt_dismissed_${userId}`;

// Push needs a service worker and the Push API, which the app checks before
// it offers push in Settings, and Notification to ask for permission.
const pushSupported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined';

// Haven Desktop shows its own notifications; these are the signals
// _initDesktopAppBanner reads to recognise it. Nor in a frame: the Capacitor
// shell that app-mobile.js bridges shows Haven in one and hands it an FCM
// token for push.
const inApp = () =>
  !!window.havenDesktop || navigator.userAgent.includes('Electron') ||
  document.documentElement.hasAttribute('data-desktop-app') || window !== window.top;

export default {
  id: 'NotificationPrompt',
  styles: `
    .hp-push-prompt {
      display: flex; align-items: center; gap: 0.5rem;
      position: relative; z-index: 1; /* above a server banner, under the header's menus */
      padding: 0.375rem 1.25rem; border-bottom: 1px solid var(--border);
      background: var(--bg-secondary); color: var(--text-primary); font-size: 0.8125rem;
    }
    .hp-push-prompt-text { flex: 1 1 auto; }
    .hp-push-prompt .btn-sm.btn-accent { font-size: 0.75rem; }
  `,
  start(ctx) {
    const app = ctx.app;
    const userId = app?.user?.id;
    const toggle = document.getElementById('push-notif-enabled');
    if (userId == null || !toggle || !pushSupported() || inApp()) return;
    // Blocked storage could not keep a Not now, so the bar would come back
    // on every load.
    try { if (localStorage.getItem(storageKey(userId))) return; } catch { return; }

    let bar = null;
    let stopped = false;
    const hide = () => { bar?.remove(); bar = null; };
    ctx.onDispose(() => { stopped = true; hide(); });
    const dismiss = () => {
      try { localStorage.setItem(storageKey(userId), '1'); }
      catch { /* storage full: the bar may come back next time */ }
      hide();
    };

    // Not awaited: ready never resolves when the service worker could not
    // register (an untrusted certificate, for one), and push cannot work then.
    navigator.serviceWorker.ready.then(() => {
      if (stopped || Notification.permission !== 'default' || toggle.disabled || toggle.checked) return;
      // Pop-ups set to Never also turn push off on this device (#5693).
      if (app.notifications?.popupCooldownMs === -1) return;
      bar = document.createElement('div');
      bar.className = 'hp-push-prompt';
      bar.setAttribute('role', 'status');
      const text = document.createElement('span');
      text.className = 'hp-push-prompt-text';
      text.textContent = ctx.t('plugins.NotificationPrompt.text', 'Get notified about DMs and mentions');
      const enable = document.createElement('button');
      enable.type = 'button';
      enable.className = 'btn-sm btn-accent';
      enable.textContent = ctx.t('plugins.NotificationPrompt.enable', 'Enable');
      const later = document.createElement('button');
      later.type = 'button';
      later.className = 'btn-sm';
      later.textContent = ctx.t('plugins.NotificationPrompt.not_now', 'Not now');
      bar.append(text, enable, later);

      enable.addEventListener('click', () => {
        dismiss();
        // In the click itself: some browsers, Safari on iPhone among them,
        // ask for permission only in answer to one, and the app's handler
        // asks before its first await.
        toggle.checked = true;
        toggle.dispatchEvent(new Event('change'));
      });
      later.addEventListener('click', dismiss);
      // The member used the toggle in Settings meanwhile: nothing left to offer.
      ctx.on(toggle, 'change', hide);
      document.querySelector('.channel-header').after(bar);
    });
  },
};
