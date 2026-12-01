import { createHash } from 'node:crypto';
import { OperationError } from './util.mjs';

// JSON with sorted keys, so the same request always has the same fingerprint.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// Remembers every operation ID for the lifetime of its owner. An identical retry shares
// the first result; a changed payload with the same ID is refused. Entries are never
// evicted, so an old ID can never run twice: when the ledger is full it refuses new work.
// Only a hash of each payload is kept, never the prompt or answer text.
export class Ledger {
  #entries = new Map();

  constructor(limit) {
    this.limit = limit;
  }

  run(id, payload, effect) {
    const fingerprint = createHash('sha256').update(canonical(payload)).digest('base64url');
    const prior = this.#entries.get(id);
    if (prior) {
      return prior.fingerprint === fingerprint
        ? prior.promise
        : Promise.reject(new OperationError('Operation ID conflict', { code: 'conflict' }));
    }
    if (this.#entries.size >= this.limit) {
      return Promise.reject(new OperationError('Operation limit reached; restart to continue', { code: 'limit' }));
    }
    const promise = Promise.resolve().then(effect);
    promise.catch(() => {}); // Callers handle the result; retries share this promise.
    this.#entries.set(id, { fingerprint, promise });
    return promise;
  }
}
