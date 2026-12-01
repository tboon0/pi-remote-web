import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Mutual proof of the agent token on the extension socket. The token itself never
// crosses the wire, so a process that takes the port while the service is down learns
// nothing it can use, and the extension shares nothing until the service has proved it
// knows the token.
//
//   extension ── nonce ──────────────────────────────────▶ service
//   extension ◀── proof('service', port, nonce), challenge ── service
//   extension ── first frame: proof('extension', port, challenge, nonce) ─▶ service
//
// Both proofs name the port. A process on an old port cannot relay a handshake to the
// service on a new port: the service signs its own port, which the extension did not dial.
export const NONCE_HEADER = 'x-pi-remote-web-nonce';
export const PROOF_HEADER = 'x-pi-remote-web-proof';
export const CHALLENGE_HEADER = 'x-pi-remote-web-challenge';

const B64_32 = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url: nonces and HMAC-SHA256 proofs.

export const newNonce = () => randomBytes(32).toString('base64url');
export const isNonce = value => typeof value === 'string' && B64_32.test(value);

export function proof(token, role, ...parts) {
  return createHmac('sha256', token).update([`pi-remote-web/${role}`, ...parts].join('\n')).digest('base64url');
}

// Never throws on peer input: anything but a well-formed proof is simply false.
export function sameProof(actual, expected) {
  return typeof actual === 'string' && B64_32.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}
