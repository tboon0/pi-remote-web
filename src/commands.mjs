import { LIMITS, hasOnly, isFilled } from './util.mjs';

export function validCommand(c) {
  const only = (...fields) => hasOnly(c, ['sessionId', 'action', ...fields]);
  if (typeof c?.sessionId !== 'string' || !c.sessionId) return false;
  switch (c.action) {
    case 'stop': case 'abort': return only();
    case 'prompt': return only('text', 'mode') && isFilled(c.text, LIMITS.prompt) && ['steer', 'followUp'].includes(c.mode);
    case 'answer':
      return typeof c.dialogId === 'string' && c.dialogId.length > 0 && (
        (only('dialogId', 'confirmed') && typeof c.confirmed === 'boolean') ||
        (only('dialogId', 'value') && typeof c.value === 'string') ||
        (only('dialogId', 'cancelled') && c.cancelled === true));
    default: return false;
  }
}
