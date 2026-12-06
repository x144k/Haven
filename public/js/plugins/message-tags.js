// Message Tags: snippets you save once and send with /tag name.
//   /tag name               sends the snippet
//   /tag add name text...   saves it (the text can run over several lines)
//   /tag remove name        deletes it
//   /tag list               shows the names
// The snippets are also one text box in the plugin's settings: each starts
// with #name on a line of its own, and the lines under it are its text.

const NAME = /^[a-z0-9_-]{1,32}$/;
const HEADER = /^#([a-z0-9_-]{1,32})\s*$/i;
const MAX_TEXT = 16000;

export function parseTags(text) {
  const tags = new Map();
  let name = null;
  let lines = [];
  const flush = () => {
    if (name) tags.set(name, lines.join('\n').trim());
    lines = [];
  };
  for (const line of String(text || '').split('\n')) {
    const header = HEADER.exec(line);
    if (header) { flush(); name = header[1].toLowerCase(); continue; }
    if (name) lines.push(line);
  }
  flush();
  for (const [key, value] of tags) if (!value) tags.delete(key);
  return tags;
}

export function serializeTags(tags) {
  return [...tags].map(([name, text]) => `#${name}\n${text}`).join('\n\n');
}

function save(ctx, tags) {
  const text = serializeTags(tags);
  if (text.length > MAX_TEXT) return false;
  ctx.settings.tags = text;
  return true;
}

const say = (ctx, key, fallback, vars, type = 'info') => ctx.toast(ctx.t(key, fallback, vars), type);

export default {
  id: 'MessageTags',
  settings: {
    tags: {
      type: 'string', multiline: true, rows: 10, maxLength: MAX_TEXT, label: 'Tags', default: '',
      placeholder: '#hello\nHi! Welcome to the server.\n\n#rules\nBe kind, and keep it on topic.',
      description: 'Start each tag with #name on a line of its own. The lines under it are what /tag name sends.',
    },
  },
  commands: [{
    name: 'tag',
    args: '<name> | add <name> <text> | remove <name> | list',
    description: 'Send a saved snippet, or add, remove and list them',
    execute(arg, ctx) {
      const tags = parseTags(ctx.settings.tags);
      const [, first = '', rest = ''] = /^(\S*)\s*([\s\S]*)$/.exec(arg);
      const action = first.toLowerCase();

      if (!action || action === 'list') {
        if (!tags.size) say(ctx, 'plugins.MessageTags.none', 'No tags yet. Save one with /tag add name text.');
        else say(ctx, 'plugins.MessageTags.list', 'Tags: {{names}}', { names: [...tags.keys()].join(', ') });
        return '';
      }
      if (action === 'add' || action === 'remove' || action === 'delete') {
        const [, rawName = '', text = ''] = /^(\S*)\s*([\s\S]*)$/.exec(rest);
        const name = rawName.toLowerCase();
        if (!NAME.test(name)) {
          say(ctx, 'plugins.MessageTags.bad_name', 'A tag name is 1 to 32 letters, digits, - or _.', {}, 'error');
          return '';
        }
        if (action === 'add') {
          if (!text.trim()) { say(ctx, 'plugins.MessageTags.no_text', 'Write the text after the name: /tag add {{name}} text', { name }, 'error'); return ''; }
          tags.set(name, text.trim());
          if (!save(ctx, tags)) { say(ctx, 'plugins.MessageTags.too_long', 'Your tags are too long to save. Remove some first.', {}, 'error'); return ''; }
          say(ctx, 'plugins.MessageTags.saved', 'Saved /tag {{name}}', { name }, 'success');
          return '';
        }
        if (!tags.delete(name)) { say(ctx, 'plugins.MessageTags.unknown', 'There is no tag named {{name}}.', { name }, 'error'); return ''; }
        save(ctx, tags);
        say(ctx, 'plugins.MessageTags.removed', 'Removed /tag {{name}}', { name }, 'success');
        return '';
      }
      const text = tags.get(action);
      if (text === undefined) { say(ctx, 'plugins.MessageTags.unknown', 'There is no tag named {{name}}.', { name: action }, 'error'); return ''; }
      return rest ? `${text}\n${rest}` : text;
    },
  }],
};
