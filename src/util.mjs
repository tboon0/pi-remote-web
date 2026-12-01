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

// Text projection of a Pi message: no reasoning, image data or tool arguments.
export function messageText(message) {
  if (!isObject(message)) return '';
  if (typeof message.content === 'string') return message.content.slice(0, LIMITS.messageText);
  if (!Array.isArray(message.content)) return '';
  return message.content.slice(0, 100).map(block => {
    if (block?.type === 'text') return String(block.text ?? '').slice(0, LIMITS.messageText);
    if (block?.type === 'toolCall') return `[Tool: ${String(block.name).slice(0, 100)}]`;
    if (block?.type === 'image') return '[Image omitted]';
    return '';
  }).filter(Boolean).join('\n').slice(0, LIMITS.messageText);
}
