// Text Replace: your own find-and-replace rules, applied to the messages you
// send and edit. One rule per line, "find => replace". A find written as
// /pattern/flags is a regular expression, and $1 in the replacement puts back
// what its first group matched.

const MAX_RULES = 100;
const REGEX = /^\/(.+)\/([dgimsuy]*)$/;
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

// The rules in `text`; a line that is not a rule, or a broken regular
// expression, is skipped and reported through onError.
export function parseRules(text, onError = () => {}) {
  const rules = [];
  for (const line of String(text || '').split('\n')) {
    if (rules.length >= MAX_RULES) break;
    const at = line.indexOf('=>');
    if (at < 0) continue;
    const find = line.slice(0, at).trim();
    const replace = line.slice(at + 2).replace(/^ /, '');
    if (!find) continue;
    const regex = REGEX.exec(find);
    if (!regex) { rules.push({ find, replace }); continue; }
    try {
      const flags = regex[2].includes('g') ? regex[2] : `${regex[2]}g`;
      rules.push({ pattern: new RegExp(regex[1], flags), replace });
    } catch (err) {
      onError(find, err);
    }
  }
  return rules;
}

export function applyRules(text, rules, { skipCode = true } = {}) {
  const run = (segment) => rules.reduce((out, rule) => (rule.pattern
    ? out.replace(rule.pattern, rule.replace)
    : out.split(rule.find).join(rule.replace)), segment);
  if (!skipCode) return run(String(text));
  return String(text).split(CODE).map((segment, i) => (i % 2 ? segment : run(segment))).join('');
}

let rules = [];

function compile(ctx) {
  rules = parseRules(ctx.settings.rules, (find, err) => ctx.warn(`skipped the rule ${find}:`, err.message));
}

function apply(msg, ctx) {
  if (rules.length) msg.content = applyRules(msg.content, rules, { skipCode: ctx.settings.skipCode });
}

export default {
  id: 'TextReplace',
  settings: {
    rules: {
      type: 'string', multiline: true, rows: 6, maxLength: 8000, label: 'Rules', default: '',
      placeholder: 'teh => the\n/\\bomw\\b/i => on my way',
      description: 'One rule per line: find => replace. Write /pattern/flags for a regular expression, and $1 in the replacement for its first group.',
    },
    skipCode: { type: 'boolean', label: 'Leave code alone', default: true, description: 'Text inside `code` and ``` blocks is not changed.' },
  },
  start: compile,
  stop() { rules = []; },
  onSettingsChange(key, value, ctx) { if (key === 'rules') compile(ctx); },
  onBeforeSend: apply,
  onBeforeEdit: apply,
};
