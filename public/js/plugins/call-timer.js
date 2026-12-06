// Call Timer: how long you have been in the voice channel, at the start of
// the voice panel. It counts from when you joined, or from when the plugin
// was switched on if you were already in a call.

const pad = (n) => String(n).padStart(2, '0');

export function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

let since = 0;
let channel = null;
let label = null;

function reset() {
  label?.remove();
  label = null;
  since = 0;
  channel = null;
}

export default {
  id: 'CallTimer',
  styles: `
    .hp-call-timer {
      align-self: center; padding: 0 0.375rem; white-space: nowrap;
      font-size: 0.75rem; font-variant-numeric: tabular-nums; color: var(--success, #3ba55d);
    }
  `,
  start(ctx) {
    const tick = () => {
      const voice = ctx.app?.voice;
      const panel = document.getElementById('voice-panel');
      if (!voice?.inVoice || !panel) return reset();
      if (!since || voice.currentChannel !== channel) {
        since = Date.now();
        channel = voice.currentChannel;
      }
      if (!label?.isConnected) {
        label = document.createElement('span');
        label.className = 'hp-call-timer';
        label.title = ctx.t('plugins.CallTimer.title', 'Time in this voice channel');
        panel.prepend(label);
      }
      label.textContent = formatElapsed(Date.now() - since);
    };
    tick();
    ctx.setInterval(tick, 1000);
  },
  stop: reset,
};
