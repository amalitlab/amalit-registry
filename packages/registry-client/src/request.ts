/**
 * The signed request (plan A6, amalit-registry#7): a joined server signs each call to the registry with one of its
 * Ed25519 keys and sends the token as `Authorization: Amalit-Server <token>`. The token is a compact JWS, header
 * `{ alg: "EdDSA", typ: "amalit-request+jwt", kid }`, over
 *
 *     { v: 1, iss: <server id>, aud: <the registry's address>, htm: <method>, htu: <path and query, as sent>,
 *       bh: <base64url(SHA-256(the body's bytes))>, iat, exp: iat + 60, jti: <base64url of 16 random bytes> }
 *
 * `bh` covers the bytes the registry reads after it has undone any `Content-Encoding`: sign the body before you
 * compress it. A call without a body hashes zero bytes.
 */
import { createHash, randomBytes, type JsonWebKey, type KeyObject, type webcrypto } from 'node:crypto';
import { CompactSign, calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK } from 'jose';
import { RegistryClientError } from './errors.js';
import { TYP } from './typ.js';

/** The longest a token may live, in seconds; the registry refuses a longer one. */
export const REQUEST_LIFETIME_SECONDS = 60;

export interface SignRequestInput {
  serverId: string;
  kid: string;
  privateKey: webcrypto.CryptoKey | KeyObject;
  /** The registry's address as it names itself (`REGISTRY_PUBLIC_URL`): no trailing slash. */
  registryUrl: string;
  method: string;
  /** The path with its query string, exactly as it is sent (`/v1/names/reserve`). */
  path: string;
  body?: Uint8Array | string;
  now?: Date;
}

export interface RequestClaims {
  v: 1;
  iss: string;
  aud: string;
  htm: string;
  htu: string;
  bh: string;
  iat: number;
  exp: number;
  jti: string;
}

/** base64url of the SHA-256 of `body` (zero bytes when there is none). */
export function bodyHash(body?: Uint8Array | string): string {
  const bytes = body === undefined ? new Uint8Array(0) : typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return createHash('sha256').update(bytes).digest('base64url');
}

/** The token for one call; the caller puts it in the `Authorization` header as `Amalit-Server <token>`. */
export async function signRequest(input: SignRequestInput): Promise<string> {
  if (!input.path.startsWith('/')) throw new RegistryClientError('REQUEST_PATH_INVALID');
  const iat = Math.floor((input.now ?? new Date()).getTime() / 1000);
  const claims: RequestClaims = {
    v: 1,
    iss: input.serverId,
    aud: input.registryUrl,
    htm: input.method.toUpperCase(),
    htu: input.path,
    bh: bodyHash(input.body),
    iat,
    exp: iat + REQUEST_LIFETIME_SECONDS,
    jti: randomBytes(16).toString('base64url'),
  };
  return new CompactSign(new TextEncoder().encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: 'EdDSA', typ: TYP.request, kid: input.kid })
    .sign(input.privateKey);
}

/** A new Ed25519 key pair for a server, as JWKs, and its `kid`: the public key's RFC 7638 SHA-256 thumbprint. */
export async function generateServerKeyPair(): Promise<{ publicJwk: JsonWebKey; privateJwk: JsonWebKey; kid: string }> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const pub = await exportJWK(publicKey);
  const publicJwk: JWK = { kty: pub.kty, crv: pub.crv, x: pub.x };
  return { publicJwk: publicJwk as JsonWebKey, privateJwk: (await exportJWK(privateKey)) as JsonWebKey, kid: await calculateJwkThumbprint(publicJwk) };
}
