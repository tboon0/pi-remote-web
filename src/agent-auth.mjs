import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Mutual proof of the agent token on the extension socket. The token itself never
// crosses the wire, so a process that takes the port while the service is down learns
// nothing it can use, and the extension shares nothing until the service has proved it
// knows the token.
//
//   extension ── nonce ─────────────────────────▶ service
//   extension ◀── proof('service', nonce), challenge ── service
//   extension ── first frame: proof('extension', challenge, nonce) ─▶ service
export const NONCE_HEADER = 'x-pi-remote-web-nonce';
export const PROOF_HEADER = 'x-pi-remote-web-proof';
export const CHALLENGE_HEADER = 'x-pi-remote-web-challenge';

const NONCE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url.

export const newNonce = () => randomBytes(32).toString('base64url');
export const isNonce = value => typeof value === 'string' && NONCE.test(value);

export function proof(token, role, ...parts) {
  return createHmac('sha256', token).update([`pi-remote-web/${role}`, ...parts].join('\n')).digest('base64url');
}

export function sameProof(actual, expected) {
  return typeof actual === 'string' && actual.length === expected.length &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}
