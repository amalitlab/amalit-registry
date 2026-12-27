/**
 * P-256 keys as JWKs: the only key type the registry signs with (B7, ES256). One place judges what a public key and a
 * private key are, for the signers, the boot check, the key scripts and `jwks.json`.
 */
import { createPublicKey } from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';
import { calculateJwkThumbprint } from 'jose';

// A type alias, not an interface: it is assignable to `JsonWebKey` and to Prisma's JSON input.
export type PublicP256Jwk = {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
};

/** A 32-byte value in base64url without padding. */
const COORD = /^[A-Za-z0-9_-]{43}$/;

function bytes32(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !COORD.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === value ? new Uint8Array(bytes) : null;
}

/**
 * `{ kty, crv, x, y }` when `value` holds a P-256 public key whose point is on the curve, else null. Any other member
 * (a `d`, a `kid`) is dropped: what this returns is always public.
 */
export function publicP256Of(value: unknown): PublicP256Jwk | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.kty !== 'EC' || v.crv !== 'P-256' || !bytes32(v.x) || !bytes32(v.y)) return null;
  const jwk: PublicP256Jwk = { kty: 'EC', crv: 'P-256', x: v.x as string, y: v.y as string };
  try {
    createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    return null;
  }
  return jwk;
}

/** True when `value` is exactly a P-256 public key: those four members and nothing else, so never a private `d`. */
export function isExactPublicP256(value: unknown): boolean {
  return publicP256Of(value) !== null && Object.keys(value as object).sort().join(',') === 'crv,kty,x,y';
}

/** The uncompressed point, `04 || x || y`. */
export function pointOf(jwk: PublicP256Jwk): Uint8Array {
  return Uint8Array.from([4, ...Buffer.from(jwk.x, 'base64url'), ...Buffer.from(jwk.y, 'base64url')]);
}

/** The key id: the RFC 7638 SHA-256 thumbprint, base64url. */
export function kidOf(jwk: PublicP256Jwk): Promise<string> {
  return calculateJwkThumbprint(jwk, 'sha256');
}

export interface PrivateP256 {
  /** `{ kty, crv, x, y, d }` and nothing else. */
  jwk: PublicP256Jwk & { d: string };
  publicJwk: PublicP256Jwk;
  secret: Uint8Array;
}

/** A P-256 private JWK whose `d` is a valid scalar and gives its `x` and `y`, or null. */
export function privateP256Of(value: unknown): PrivateP256 | null {
  const publicJwk = publicP256Of(value);
  const secret = publicJwk ? bytes32((value as Record<string, unknown>).d) : null;
  if (!publicJwk || !secret || !p256.utils.isValidSecretKey(secret)) return null;
  if (Buffer.compare(Buffer.from(p256.getPublicKey(secret, false)), Buffer.from(pointOf(publicJwk))) !== 0) return null;
  return { jwk: { ...publicJwk, d: (value as Record<string, string>).d! }, publicJwk, secret };
}
