// Unindent: code pasted from an editor often keeps the indentation it had
// there. This removes the indentation that every line of a ``` block shares,
// so the block starts at the left edge and its own nesting stays.

function indentOf(line) {
  return /^[ \t]*/.exec(line)[0].length;
}

export function unindentBlock(code) {
  const lines = code.split('\n');
  const widths = lines.filter(line => line.trim()).map(indentOf);
  const shared = widths.length ? Math.min(...widths) : 0;
  if (!shared) return code;
  return lines.map(line => line.slice(Math.min(shared, indentOf(line)))).join('\n');
}

export function unindent(text) {
  return String(text).replace(/```([^\n`]*)\n([\s\S]*?)```/g, (all, lang, body) => `\`\`\`${lang}\n${unindentBlock(body)}\`\`\``);
}

function apply(msg) {
  if (msg.content.includes('```')) msg.content = unindent(msg.content);
}

export default {
  id: 'Unindent',
  onBeforeSend: apply,
  onBeforeEdit: apply,
};
