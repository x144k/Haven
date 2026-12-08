// Last Channel: Haven starts on the channel or DM you had open last time,
// instead of the welcome screen. It is remembered on this device for each
// account, by the channel's id, which stays the same when its code rotates.
// A channel link or an invite in the address still wins, and a channel you
// can no longer see is skipped.

const storageKey = (userId) => `haven_last_channel_${userId}`;

// Opening a channel marks it read on all your devices, so it waits until
// Haven is being looked at: the test the app makes before it marks a new
// message in the open channel read (app-socket-channels.js).
const viewing = () => !document.hidden &&
  (!window.havenDesktop?.pageFocusFollowsWindow || document.hasFocus());

function remember(app) {
  const userId = app.user?.id;
  const channel = app.channels?.find(c => c.code === app.currentChannel);
  if (userId == null || channel?.id == null) return;
  try { localStorage.setItem(storageKey(userId), String(channel.id)); }
  catch { /* private mode: the next start opens on the welcome screen */ }
}

// The app's own channels-list handler runs before this (it was registered
// first). It takes a link or an invite from the address and marks it handled.
function reopen(app) {
  const userId = app.user?.id;
  if (userId == null || app.currentChannel || app._channelLinkHandled || app._inviteHandled) return;
  let saved = null;
  try { saved = localStorage.getItem(storageKey(userId)); } catch { return; }
  const channel = saved && app.channels?.find(c => String(c.id) === saved);
  if (channel) app.switchChannel(channel.code);
}

export default {
  id: 'LastChannel',
  start(ctx) {
    const app = ctx.app;
    if (!app) return;
    ctx.patch.after(app, 'switchChannel', () => remember(app));
    // Built-in plugins start after the app, so the first channel list may
    // already be in. Otherwise wait for it. It tries once, with the list in
    // and Haven in view: a reconnect later must not pull you off the welcome
    // screen.
    let listed = !!app.channels?.length;
    let pending = true;
    const tryReopen = () => {
      if (!pending || !listed || !viewing()) return;
      pending = false;
      reopen(app);
    };
    // Saving here and on each list also keeps a channel opened before this
    // started or before the list was in: a link in the address, or a push
    // tapped in the phone apps.
    ctx.onSocket('channels-list', () => {
      listed = true;
      tryReopen();
      remember(app);
    });
    ctx.on(document, 'visibilitychange', tryReopen);
    ctx.on(window, 'focus', tryReopen);
    tryReopen();
    remember(app);
  },
};
