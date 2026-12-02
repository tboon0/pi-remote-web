// Small shared validators and limits. Every value from a browser, an agent or Pi is untrusted.

export const LIMITS = Object.freeze({
  messages: 100,
  messageText: 8000,
  prompt: 16000,
  name: 200,
  dialogValue: 8000,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = value => typeof value === 'string' && UUID.test(value);
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const hasOnly = (value, keys) => isObject(value) && Object.keys(value).every(key => keys.includes(key));
export const isText = (value, max) => typeof value === 'string' && value.length <= max;
export const isFilled = (value, max) => isText(value, max) && value.trim().length > 0;

// An error whose message is safe to show in the browser. `unknown` means Pi may or may
// not have received the request; callers must never retry it automatically. `code` names
// the error on the extension socket, so the server never forwards a peer's own text.
export class OperationError extends Error {
  constructor(message, { unknown = false, code } = {}) {
    super(message);
    this.unknown = unknown;
    this.code = code;
  }
}

// The field that says what a built-in tool call does; other tools show all arguments.
const TOOL_FIELDS = Object.freeze({ bash: 'command', read: 'path', write: 'path', edit: 'path' });
const oneLine = value => value.replace(/\s+/g, ' ').trim();

// One line for a tool call: `[Tool: name] summary`. The summary is capped at 300
// characters and can hold secrets, just like tool output.
function toolCallText(block) {
  const name = oneLine(String(block?.name)).slice(0, 100);
  const args = block?.arguments;
  const field = Object.hasOwn(TOOL_FIELDS, name) ? TOOL_FIELDS[name] : '';
  let summary = '';
  if (field && isObject(args) && typeof args[field] === 'string') summary = args[field];
  else if (typeof args === 'string') summary = args;
  else if (args !== undefined && !(isObject(args) && Object.keys(args).length === 0)) {
    try { summary = JSON.stringify(args) ?? ''; } catch { summary = ''; }
  }
  summary = oneLine(summary.slice(0, 2000));
  if (summary.length > 300) summary = `${summary.slice(0, 299)}…`;
  return summary ? `[Tool: ${name}] ${summary}` : `[Tool: ${name}]`;
}

// Text projection of a Pi message: no reasoning or image data; tool calls as one line each.
export function messageText(message) {
  if (!isObject(message)) return '';
  if (typeof message.content === 'string') return message.content.slice(0, LIMITS.messageText);
  if (!Array.isArray(message.content)) return '';
  return message.content.slice(0, 100).map(block => {
    if (block?.type === 'text') return String(block.text ?? '').slice(0, LIMITS.messageText);
    if (block?.type === 'toolCall') return toolCallText(block);
    if (block?.type === 'image') return '[Image omitted]';
    return '';
  }).filter(Boolean).join('\n').slice(0, LIMITS.messageText);
}

// A transcript entry for a Pi message, or null when it has nothing to show, such as an
// assistant message with only reasoning. A stopped or failed reply with no text gets a
// fixed note: Pi's own error text is never shown, as it can hold paths.
export function transcriptEntry(message) {
  const text = messageText(message);
  if (text || message?.role !== 'assistant') return { role: message?.role, text };
  if (message.stopReason === 'aborted') return { role: 'assistant', text: '[Stopped]' };
  if (message.stopReason === 'error') return { role: 'assistant', text: '[Pi reported an error]' };
  return null;
}

// The last LIMITS.messages entries worth showing, read from the end.
export function transcript(messages) {
  const entries = [];
  for (let i = messages.length - 1; i >= 0 && entries.length < LIMITS.messages; i--) {
    const entry = transcriptEntry(messages[i]);
    if (entry) entries.push(entry);
  }
  return entries.reverse();
}
