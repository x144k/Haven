// Console Shortcuts: short names for tinkering in the browser console, and an
// optional log of every socket event in and out.
//   $app       the app            $socket   its socket
//   $plugins   window.HavenPlugins $api     window.HavenApi
//   $me        you                $channel  the open channel's code
// A name some other script already uses is left alone.

const SHORTCUTS = {
  $app: () => window.app,
  $socket: () => window.app?.socket,
  $plugins: () => window.HavenPlugins,
  $api: () => window.HavenApi,
  $me: () => window.app?.user,
  $channel: () => window.app?.currentChannel,
};

let installed = [];
let logging = null;

function install() {
  for (const [name, get] of Object.entries(SHORTCUTS)) {
    if (name in window) continue;
    Object.defineProperty(window, name, { configurable: true, get });
    installed.push(name);
  }
  return installed;
}

function uninstall() {
  for (const name of installed) delete window[name];
  installed = [];
}

function setLogging(on, ctx) {
  if (logging) {
    logging.socket.offAny?.(logging.incoming);
    logging.socket.offAnyOutgoing?.(logging.outgoing);
    logging = null;
  }
  const socket = ctx.socket;
  if (!on || typeof socket?.onAny !== 'function') return;
  const incoming = (event, ...args) => console.debug('%c⬇ %s', 'color:#3ba55d', event, ...args);
  const outgoing = (event, ...args) => console.debug('%c⬆ %s', 'color:#5865f2', event, ...args);
  socket.onAny(incoming);
  socket.onAnyOutgoing?.(outgoing);
  logging = { socket, incoming, outgoing };
}

export default {
  id: 'ConsoleShortcuts',
  settings: {
    logSocket: {
      type: 'boolean', label: 'Log socket traffic to the console', default: false,
      description: 'Every event in and out, at the Verbose level. The log can include message text.',
    },
  },
  start(ctx) {
    const names = install();
    if (names.length) ctx.log(`${names.join(', ')} ready in the console.`);
    setLogging(ctx.settings.logSocket, ctx);
  },
  stop(ctx) {
    uninstall();
    setLogging(false, ctx);
  },
  onSettingsChange(key, value, ctx) {
    if (key === 'logSocket') setLogging(value, ctx);
  },
};
