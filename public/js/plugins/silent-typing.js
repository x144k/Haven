// Silent Typing: others no longer see "is typing" while you write.

export default {
  id: 'SilentTyping',
  settings: {
    where: {
      type: 'select', label: 'Hide your typing in', default: 'everywhere',
      options: [
        { label: 'Channels and direct messages', value: 'everywhere' },
        { label: 'Channels only', value: 'channels' },
        { label: 'Direct messages only', value: 'dms' },
      ],
    },
  },
  onTyping(info, ctx) {
    const where = ctx.settings.where;
    if (where === 'channels') return info.dm;
    if (where === 'dms') return !info.dm;
    return false;
  },
};
