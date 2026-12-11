'use strict';

// The resident bot's Claude client: one conversation turn at a time, with the
// model's own lookups answered in a loop until it writes its reply.
//
// Every reply comes from one model at one fixed request shape, so the prompt
// cache keeps working across a conversation:
//
// - The bot's standing instructions and its tool list form a fixed prefix
//   with a one-hour cache breakpoint; automatic five-minute caching covers
//   the conversation that grows after it. (A one-hour entry has to come
//   before five-minute ones, and the tools and system prompt come first.)
// - Effort is "high" for every reply and "xhigh" for hard turns. The level
//   changes through a system message with no text appended to the
//   conversation, never through the top-level setting: changing that would
//   throw the cached conversation away.
// - The conversation is append-only. The model's thinking is valid only
//   with the exact history it was produced in, so nothing sent is ever
//   edited, moved or removed; long conversations are compacted by the API.
//   A request that does break a thinking block's history has the block
//   dropped rather than failing.
// - A request the safety classifiers decline is retried by the API on the
//   fallback model it picks for that category.
//
// Every request is checked against the spending caps before it is sent and
// written to the ledger after (src/residentBot/budget.js). The client never
// falls back to a cheaper model: at a cap the turn ends with "resting".

const MODEL = 'claude-opus-5-5';
const JUDGE_MODEL = 'claude-haiku-5-5';
const BETAS = [
  'mid-conversation-output-config-2026-07-01',
  'server-side-fallback-2026-07-01',
  'thinking-binding-controls-2026-08-01',
  'compact-2026-01-12',
];
const BASE_EFFORT = 'high';
const EFFORTS = ['high', 'xhigh'];
const LIMIT_NOTE = 'No more lookups are available for this reply. Answer with what you have found, and say what you could not check.';

// The SDK client. The base URL is fixed rather than read from
// ANTHROPIC_BASE_URL, so a stray variable cannot send the key elsewhere, and
// requests go through the global fetch, which Haven's outbound proxy
// support replaces when a proxy is set.
function createClient({ apiKey, Anthropic = require('@anthropic-ai/sdk').Anthropic, fetch = (...args) => globalThis.fetch(...args) } = {}) {
  if (!apiKey) throw new Error('the resident bot has no API key');
  return new Anthropic({ apiKey, baseURL: 'https://api.anthropic.com', fetch, logLevel: 'warn', maxRetries: 2 });
}

// The effort the next reply runs at: the last level set in the conversation.
// The API replaces everything before a compaction block with its summary,
// effort messages included, so past one the level is the top-level one
// again. (A compaction partway through a turn drops that turn's level for
// its remaining requests: a new level takes effect only after a user
// message with new input, so the next turn sets it again.)
function effortOf(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'system' && m.output_config?.effort) return m.output_config.effort;
    if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b.type === 'compaction')) return BASE_EFFORT;
  }
  return BASE_EFFORT;
}

function request({ system, tools, messages, maxTokens }) {
  return {
    model: MODEL,
    max_tokens: maxTokens,
    betas: BETAS,
    thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    output_config: { effort: BASE_EFFORT },
    fallbacks: 'default',
    cache_control: { type: 'ephemeral' },
    context_management: { edits: [{ type: 'compact_20260112' }] },
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    tools,
    messages,
  };
}

// The assistant turn as it goes back into the conversation. When the API
// switched to a fallback model partway through, the thinking and tool calls
// written before the switch belong to the declined attempt and are left
// out; the switch marker stays where it was, since the API checks the
// thinking around it by its position.
function forTranscript(content) {
  const last = content.map(b => b.type).lastIndexOf('fallback');
  if (last < 0) return content;
  const answered = new Set(content.filter(b => b.type?.endsWith('_tool_result')).map(b => b.tool_use_id));
  return content.filter((b, i) => i >= last || !(
    b.type === 'thinking' || b.type === 'redacted_thinking' || b.type === 'tool_use'
    || (b.type === 'server_tool_use' && !answered.has(b.id))));
}

function textOf(content) {
  return content.filter(b => b.type === 'text').map(b => b.text).join('');
}

function toolResult(id, content, isError = false) {
  return isError ? { type: 'tool_result', tool_use_id: id, content, is_error: true } : { type: 'tool_result', tool_use_id: id, content };
}

// Runs one turn. messages is the conversation so far, ending with the new
// user message; it is not changed. Returns the messages to append to the
// conversation (in order) and the reply:
//
//   status  done       the reply is in text
//           empty      the model ended its turn without writing anything;
//                      the empty turn is not kept (unless it holds a
//                      compaction), so the conversation can go on
//           truncated  the reply hit maxTokens; text holds what was written
//           refused    the classifiers declined, fallback included
//           resting    a spending cap was reached (period: day or month)
//           stopped    the loop ran past its request limit
//
// execute(name, input) answers a tool call with a string or a JSON-able
// value; a throw goes back to the model as an error result. After
// maxToolCalls calls every further one is answered with a note to finish.
async function runTurn({
  client, budget, system, tools = [], execute = async () => { throw new Error('no tools'); }, messages,
  effort = BASE_EFFORT, route = 'reply', maxToolCalls = 20, maxTokens = 32000, conversation = null, signal, onEvent = () => {},
}) {
  if (!EFFORTS.includes(effort)) throw new Error(`effort must be one of ${EFFORTS.join(', ')}`);
  if (!messages.length || messages[messages.length - 1].role !== 'user') throw new Error('the conversation must end with the new user message');
  const history = [...messages];
  const appended = [];
  const add = (m) => { appended.push(m); history.push(m); };
  const base = { appended, text: '', toolCalls: 0, usd: 0, model: MODEL };
  // Placed right after the new user message, the level applies to this reply.
  if (effortOf(messages) !== effort) add({ role: 'system', content: [], output_config: { effort } });

  let calls = 0;
  for (let n = 0; n <= maxToolCalls + 2; n++) {
    const gate = budget.check(route);
    if (!gate.ok) return { ...base, status: 'resting', period: gate.period, toolCalls: calls };
    let message;
    const stream = client.beta.messages.stream(request({ system, tools, messages: history, maxTokens }), { signal });
    try {
      message = await stream.finalMessage();
    } catch (err) {
      // A stream cut off partway (aborted, a dropped connection, an error
      // event) was billed for what it had done: record the usage it got.
      budget.record({ route, effort, message: stream.currentMessage ?? null, requestModel: MODEL, outcome: 'error', conversation });
      throw err;
    }
    base.usd += budget.record({ route, effort, message, requestModel: MODEL, conversation }).usd;
    base.model = message.model || MODEL;
    const dropped = (message.input_transformations || []).filter(t => t.type === 'thinking_dropped');
    if (dropped.length) onEvent({ type: 'thinking_dropped', count: dropped.length });

    if (message.stop_reason === 'refusal') {
      return { ...base, status: 'refused', category: message.stop_details?.category ?? null, toolCalls: calls };
    }
    const content = forTranscript(message.content);
    const uses = content.filter(b => b.type === 'tool_use');
    // A tool call cut off by maxTokens may have a truncated input, and a
    // turn with an unanswered call cannot stay in the conversation.
    if (message.stop_reason === 'max_tokens' && uses.length) {
      return { ...base, status: 'truncated', text: textOf(content), toolCalls: calls };
    }
    const text = textOf(content);
    if (message.stop_reason === 'end_turn' && !uses.length && !text.trim()) {
      if (content.some(b => b.type === 'compaction')) add({ role: 'assistant', content });
      return { ...base, status: 'empty', toolCalls: calls };
    }
    add({ role: 'assistant', content });
    if (message.stop_reason === 'pause_turn') continue;
    if (message.stop_reason !== 'tool_use' || !uses.length) {
      return { ...base, status: message.stop_reason === 'max_tokens' ? 'truncated' : 'done', text, toolCalls: calls };
    }
    // Every result of one round goes back in one message.
    const results = [];
    for (const use of uses) {
      if (calls >= maxToolCalls) { results.push(toolResult(use.id, LIMIT_NOTE, true)); continue; }
      calls++;
      try {
        const out = await execute(use.name, use.input);
        results.push(toolResult(use.id, typeof out === 'string' ? out : JSON.stringify(out)));
      } catch (err) {
        results.push(toolResult(use.id, `The lookup failed: ${String(err?.message || err).slice(0, 500)}`, true));
      }
    }
    add({ role: 'user', content: results });
  }
  return { ...base, status: 'stopped', toolCalls: calls };
}

// A short structured decision from the small model (whether to speak, how
// hard a question is). Returns the parsed object, or null when declined.
async function judge({ client, budget, system, input, schema, maxTokens = 1024, conversation = null, signal }) {
  const gate = budget.check('judge');
  if (!gate.ok) return null;
  let message;
  try {
    message = await client.messages.create({
      model: JUDGE_MODEL,
      max_tokens: maxTokens,
      thinking: { type: 'disabled' },
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      system,
      messages: [{ role: 'user', content: input }],
    }, { signal });
  } catch (err) {
    budget.record({ route: 'judge', requestModel: JUDGE_MODEL, outcome: 'error', conversation });
    throw err;
  }
  budget.record({ route: 'judge', effort: 'low', message, requestModel: JUDGE_MODEL, conversation });
  if (message.stop_reason !== 'end_turn') return null;
  return JSON.parse(textOf(message.content));
}

module.exports = { MODEL, JUDGE_MODEL, BETAS, BASE_EFFORT, EFFORTS, createClient, effortOf, forTranscript, runTurn, judge };
