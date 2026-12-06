// Voice Narrator: says out loud when someone joins or leaves the voice
// channel you are in. Your browser makes the speech on your device, so no
// audio or text goes anywhere. Nothing is said while you are deafened.

export function phrase(template, name) {
  return String(template || '').replace(/\{\{\s*user\s*\}\}/g, name).trim().slice(0, 200);
}

function announce(data, ctx, key) {
  const app = ctx.app;
  const voice = app?.voice;
  const user = data?.user;
  if (!voice?.inVoice || voice.isDeafened || !user || data.channelCode !== voice.currentChannel) return;
  if (String(user.id) === String(app.user?.id)) return;
  if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance !== 'function') return;
  const name = app._getNickname?.(user.id, user.username) || user.username || '';
  const text = phrase(ctx.settings[key], name);
  if (!text) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.volume = ctx.settings.volume / 100;
  utterance.rate = ctx.settings.rate;
  speechSynthesis.speak(utterance);
}

export default {
  id: 'VcNarrator',
  settings: {
    joinMessage: { type: 'string', label: 'When someone joins', default: '{{user}} joined', description: '{{user}} is replaced by their name. Leave it empty to stay quiet.' },
    leaveMessage: { type: 'string', label: 'When someone leaves', default: '{{user}} left' },
    volume: { type: 'slider', label: 'Volume', default: 80, min: 0, max: 100, step: 5, unit: '%' },
    rate: { type: 'slider', label: 'Speed', default: 1.1, min: 0.5, max: 2, step: 0.1, unit: '×' },
  },
  socket: {
    'voice-user-joined'(data, ctx) { announce(data, ctx, 'joinMessage'); },
    'voice-user-left'(data, ctx) { announce(data, ctx, 'leaveMessage'); },
  },
};
