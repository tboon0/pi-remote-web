import { LIMITS, hasOnly, isFilled, isObject, isText, isUuid } from './util.mjs';

export const ATTACHED_ACTIONS = Object.freeze(['prompt', 'abort', 'rename']);

// One command shape for every session. Unknown fields are refused, so a browser can
// never smuggle a path, a shell command or a raw Pi RPC record through this route.
export function validateCommand(value) {
  const base = ['id', 'sessionId', 'epoch', 'action'];
  if (!isObject(value) || !isUuid(value.id) || !isFilled(value.sessionId, LIMITS.name) || !isUuid(value.epoch)) return null;
  const command = { id: value.id, sessionId: value.sessionId, epoch: value.epoch, action: value.action };
  switch (value.action) {
    case 'abort':
    case 'stop':
      return hasOnly(value, base) ? command : null;
    case 'prompt':
      if (!hasOnly(value, [...base, 'text', 'mode']) || !isFilled(value.text, LIMITS.prompt) ||
          (value.mode !== undefined && !['steer', 'followUp'].includes(value.mode))) return null;
      return { ...command, text: value.text, mode: value.mode ?? 'steer' };
    case 'rename':
      if (!hasOnly(value, [...base, 'name']) || !isFilled(value.name, LIMITS.name)) return null;
      return { ...command, name: value.name.trim() };
    case 'answer': {
      if (!isFilled(value.dialogId, LIMITS.name)) return null;
      const answers = ['cancelled', 'confirmed', 'value'].filter(key => Object.hasOwn(value, key));
      if (answers.length !== 1 || !hasOnly(value, [...base, 'dialogId', ...answers])) return null;
      const [key] = answers;
      if ((key === 'cancelled' && value.cancelled !== true) ||
          (key === 'confirmed' && typeof value.confirmed !== 'boolean') ||
          (key === 'value' && !isText(value.value, LIMITS.dialogValue))) return null;
      return { ...command, dialogId: value.dialogId, [key]: value[key] };
    }
    default:
      return null;
  }
}
