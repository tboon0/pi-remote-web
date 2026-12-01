import { OperationError } from './util.mjs';

// Remembers every operation ID for the lifetime of its owner. An identical retry shares
// the first result; a changed payload with the same ID is refused. Entries are never
// evicted, so an old ID can never run twice: when the ledger is full it refuses new work.
export class Ledger {
  #entries = new Map();

  constructor(limit) {
    this.limit = limit;
  }

  run(id, payload, effect) {
    const fingerprint = JSON.stringify(payload);
    const prior = this.#entries.get(id);
    if (prior) {
      return prior.fingerprint === fingerprint
        ? prior.promise
        : Promise.reject(new OperationError('Operation ID conflict'));
    }
    if (this.#entries.size >= this.limit) return Promise.reject(new OperationError('Operation limit reached; restart to continue'));
    const promise = Promise.resolve().then(effect);
    promise.catch(() => {}); // Callers handle the result; retries share this promise.
    this.#entries.set(id, { fingerprint, promise });
    return promise;
  }
}
