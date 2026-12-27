/** Test helper: P-256 keys as JWKs, and the public half of one. */
import { generateKeyPairSync } from 'node:crypto';
import type { JWK } from 'jose';

/** A fresh P-256 private JWK: `{ kty, crv, x, y, d }`. */
export function newP256Jwk(): JWK {
  return generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }) as JWK;
}

/** The public half: exactly `{ kty, crv, x, y }`. */
export function publicOf(jwk: JWK): JWK {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}
