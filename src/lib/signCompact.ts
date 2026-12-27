/**
 * A compact JWS signed with ES256 through a {@link DigestSigner}. `jose`'s `SignJWT` cannot be used: it wants the
 * private key, and the registry's never leaves its KMS (A7). The registry hashes the signing input itself and hands
 * the signer the 32-byte digest only (U12).
 */
import { createHash } from 'node:crypto';
import { RegistryError } from './errors.js';
import type { DigestSigner } from './signer.js';

const b64url = (text: string) => Buffer.from(text, 'utf8').toString('base64url');

/** `base64url(header) . base64url(payload) . base64url(R||S)`, with the header `{ alg: 'ES256', typ, kid }`. */
export async function signCompactEs256(header: { typ: string; kid: string }, payload: object, signer: DigestSigner): Promise<string> {
  if (header.kid !== signer.kid) throw new RegistryError('INTERNAL');
  const input = `${b64url(JSON.stringify({ alg: 'ES256', typ: header.typ, kid: header.kid }))}.${b64url(JSON.stringify(payload))}`;
  const digest = new Uint8Array(createHash('sha256').update(input, 'ascii').digest());
  const signature = await signer.signDigest(digest);
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new RegistryError('INTERNAL');
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}
