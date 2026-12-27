/** The one reading of an Ed25519 public key (#69 item 9): used by the operations that write a key (addServer, addServerKey, replaceServerKeys) and by the directory that serves it. */
import { OperatorError } from './operatorError.js';

/**
 * An Ed25519 PUBLIC JWK: kty OKP, crv Ed25519, no private member d, and `x` the canonical base64url (no padding) of exactly 32
 * bytes: decode, check the length, re-encode and compare. Another spelling of the same bytes (an unused bit set) would give
 * another thumbprint and so slip past `key-known`. Returns the member set the thumbprint covers.
 */
export function publicKeyOf(jwk: unknown): { kty: 'OKP'; crv: 'Ed25519'; x: string } {
  const key = parsePublicEd25519(jwk);
  if (key === null) throw new OperatorError('key-invalid');
  return key;
}

/**
 * The same reading with no operator error: `null` for anything that is not an Ed25519 public JWK. The read path (the directory)
 * uses this one, so it does not depend on an error type of the operator scripts (#82 F11).
 */
export function parsePublicEd25519(jwk: unknown): { kty: 'OKP'; crv: 'Ed25519'; x: string } | null {
  if (typeof jwk !== 'object' || jwk === null || Array.isArray(jwk)) return null;
  const k = jwk as Record<string, unknown>;
  if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || 'd' in k) return null;
  const bytes = Buffer.from(k.x, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== k.x) return null;
  return { kty: 'OKP', crv: 'Ed25519', x: k.x };
}
