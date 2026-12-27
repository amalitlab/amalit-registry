/** The one reading of an Ed25519 public key (#69 item 9): used by the operations that write a key (addServer, addServerKey, replaceServerKeys) and by the directory that serves it. */
import { OperatorError } from './operatorError.js';

/**
 * An Ed25519 PUBLIC JWK: kty OKP, crv Ed25519, no private member d, and `x` the canonical base64url (no padding) of exactly 32
 * bytes: decode, check the length, re-encode and compare. Another spelling of the same bytes (an unused bit set) would give
 * another thumbprint and so slip past `key-known`. Returns the member set the thumbprint covers.
 */
export function publicKeyOf(jwk: unknown): { kty: 'OKP'; crv: 'Ed25519'; x: string } {
  if (typeof jwk !== 'object' || jwk === null || Array.isArray(jwk)) throw new OperatorError('key-invalid');
  const k = jwk as Record<string, unknown>;
  if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || 'd' in k) throw new OperatorError('key-invalid');
  const bytes = Buffer.from(k.x, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== k.x) throw new OperatorError('key-invalid');
  return { kty: 'OKP', crv: 'Ed25519', x: k.x };
}
