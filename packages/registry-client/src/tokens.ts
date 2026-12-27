/**
 * What the hop, link and change checks share (internal: not exported from the package). Each helper throws a plain `Error`;
 * its caller turns any throw into the one code of its check, so nothing of a token reaches an error.
 */
import { calculateJwkThumbprint, compactVerify, decodeProtectedHeader, importJWK, type JWK } from 'jose';

/** Three base64url segments. */
export const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
/** The longest a hop may be: its payload is about 250 bytes. */
export const MAX_HOP_TOKEN = 1024;
/** The longest a change may be. */
export const MAX_CHANGE_TOKEN = 1024;
/**
 * The longest a link may be. It holds a receipt (up to 4,096 characters, which is base64url'd again inside the payload) and up to 8
 * hops (each up to 1,024, likewise), so the receipt's own cap of 4,096 does not fit it; an 8-hop link is about 13,000 characters.
 */
export const MAX_LINK_TOKEN = 20_480;

const HEADER_MEMBERS = 'alg,kid,typ';

/** The member names of an `alg`, as each `typ` pins one. */
export type Alg = 'EdDSA' | 'ES256';

/** True for the canonical base64url of exactly 64 bytes: both signatures here (Ed25519, ES256 raw) are 64 bytes. */
export function isCanonicalSignature64(segment: string): boolean {
  const bytes = Buffer.from(segment, 'base64url');
  return bytes.length === 64 && bytes.toString('base64url') === segment;
}

/** The header, which must be exactly `{ alg, typ, kid }` with the given `typ` and `alg`. Returns the `kid`. */
export function readHeader(token: string, typ: string, alg: Alg): string {
  const header = decodeProtectedHeader(token);
  if (Object.keys(header).sort().join(',') !== HEADER_MEMBERS) throw new Error('header');
  if (header.typ !== typ || header.alg !== alg || typeof header.kid !== 'string') throw new Error('header');
  return header.kid;
}

/** The payload as parsed JSON, without checking the signature. Strict UTF-8; anything but JSON throws. */
export function readPayload(token: string): unknown {
  const segment = token.split('.')[1] ?? '';
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) throw new Error('payload');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

/** `{ kty, crv, x }` of an Ed25519 public key, or null. Anything else the JWK holds is dropped. */
export function publicEd25519(jwk: JWK): JWK | null {
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') return null;
  return { kty: 'OKP', crv: 'Ed25519', x: jwk.x };
}

/** `{ kty, crv, x, y }` of a P-256 public key, or null. Anything else the JWK holds is dropped. */
export function publicP256(jwk: JWK): JWK | null {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

/**
 * Verifies the signature of `token` under `jwk`, which must be the key `kid` names (its RFC 7638 thumbprint), with the one `alg`
 * given. Throws on any failure.
 */
export async function verifySignature(token: string, jwk: JWK, kid: string, alg: Alg): Promise<void> {
  if ((await calculateJwkThumbprint(jwk, 'sha256')) !== kid) throw new Error('kid');
  const key = await importJWK(jwk, alg);
  await compactVerify(token, key, { algorithms: [alg] });
}

/** Half the order of P-256: an ES256 signature with S above it is the other form of one with the low S. The one copy, for receipts and changes. */
export const HALF_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n / 2n;

/** True if the (canonical, 64 byte) ES256 signature segment has a low S: a token then has one spelling only. */
export function isLowS(segment: string): boolean {
  return BigInt(`0x${Buffer.from(segment, 'base64url').subarray(32).toString('hex')}`) <= HALF_N;
}
