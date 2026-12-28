/**
 * ES256 compact tokens as the registry signs them (`signCompact.ts` there): the header is exactly `{ alg, typ, kid }`, the signature
 * is the 64-byte R||S form with the low S, so the package's own verifiers accept it. The kid is the key's RFC 7638 thumbprint.
 * Test equipment: the private key is in this process.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

/** The order of the P-256 group. */
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

export interface SigningKey {
  kid: string;
  publicJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  privateKey: KeyObject;
}

/** RFC 7638: the SHA-256 of the key's required members in lexicographic order, as base64url. */
export function thumbprintOf(jwk: { kty?: string; crv?: string; x?: string; y?: string }): string {
  const members = jwk.kty === 'EC' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } : { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

export function makeSigningKey(): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const publicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } as const;
  return { kid: thumbprintOf(publicJwk), publicJwk, privateKey };
}

const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

/** A compact JWS with `{ alg: ES256, typ, kid }`, signed with `key`; `kid` may name another key (a forged header). */
export function signCompact(key: SigningKey, header: { typ: string; kid: string }, payload: object): string {
  const input = `${b64url(JSON.stringify({ alg: 'ES256', typ: header.typ, kid: header.kid }))}.${b64url(JSON.stringify(payload))}`;
  const raw = sign('sha256', Buffer.from(input, 'ascii'), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  let s = BigInt(`0x${raw.subarray(32).toString('hex')}`);
  if (s > ORDER / 2n) s = ORDER - s;
  const signature = Buffer.concat([raw.subarray(0, 32), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]);
  return `${input}.${signature.toString('base64url')}`;
}
