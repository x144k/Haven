// Reveal All Spoilers: Ctrl+click (Cmd+click on a Mac) a spoiler to reveal
// every spoiler in the same list of messages, and again to hide them all.
// A plain click still reveals one, as before.

const SPOILERS = '.spoiler, .spoiler-media';
const LISTS = '#messages, #thread-messages, #dm-pip-messages, #search-panel-list';

export function toggleAll(spoiler) {
  const scope = spoiler.closest(LISTS) || spoiler.ownerDocument;
  const reveal = !spoiler.classList.contains('revealed');
  for (const el of scope.querySelectorAll(SPOILERS)) el.classList.toggle('revealed', reveal);
  return reveal;
}

export default {
  id: 'RevealAllSpoilers',
  start(ctx) {
    // Capture runs before the lists' own click handlers, which would reveal
    // only the one spoiler and open a picture.
    ctx.on(document, 'click', (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const spoiler = event.target?.closest?.(SPOILERS);
      if (!spoiler) return;
      event.preventDefault();
      event.stopPropagation();
      toggleAll(spoiler);
    }, true);
  },
};
