/**
 * The link (plan A6, D-2026-12-25-003): a compact JWS, `typ` `amalit-link+jwt`, `EdDSA`, that the issuing server signs for the
 * server the person goes to. It carries the receipt and the hops, lives 300 seconds and is accepted once (`jti`).
 *
 *     { v: 1, iss: <issuer>, aud: <the next server>, iat, exp: iat + 300, jti: <16 random bytes>,
 *       receipt: <receipt>, hops: [ <earlier hops>, <this hop> ] }
 *
 *
 * `bind` is one proof of the same person: `{ m, d, team? }`, the method the person picked at this server, the digest of it with
 * this link's `jti` (`bindDigest`), and for `apple` this server's developer team. The token never holds the proof's value.
 */
import { randomBytes, type KeyObject, type webcrypto } from 'node:crypto';
import { CompactSign } from 'jose';
import { bindDigest } from './bind.js';
import { RegistryClientError } from './errors.js';
import { buildHop } from './hop.js';
import { BIND_METHODS, MAX_TEAM, receiptClaimsSchema, type BindMethod } from './schemas.js';
import { TYP } from './typ.js';
import { MAX_LINK_TOKEN, readPayload } from './tokens.js';

/** The longest a link lives, in seconds (check 2 refuses a longer one). */
export const LINK_LIFETIME_SECONDS = 300;
/** The most hops a link may carry (check 4). */
export const MAX_HOPS = 8;

export interface BuildLinkInput {
  issuer: string;
  kid: string;
  privateKey: webcrypto.CryptoKey | KeyObject;
  audience: string;
  /** The receipt, compact. It is read for `sub` and not verified: the issuer holds it. */
  receipt: string;
  /** The hops this server received, oldest first; it adds its own. */
  earlierHops: readonly string[];
  /**
   * The one sign-in the person picked at this server: the method and its value (the provider's account id, or the address), and for
   * `apple` this server's developer team (required for `apple`, refused for any other method). Only its digest goes into the link.
   */
  proof: { m: BindMethod; value: string; team?: string };
  now?: Date;
}

/**
 * The link and its `jti` and `exp`, for the issuer to keep nothing but the `jti` it may need. Throws
 * `RegistryClientError('LINK_INPUT_INVALID')` for a receipt that is not a user's, more than 7 earlier hops, a proof that cannot be
 * built (an unknown method, an empty value, `team` missing for `apple` or given for another method), or a token longer than a
 * verifier accepts.
 */
export async function buildLink(input: BuildLinkInput): Promise<{ token: string; jti: string; exp: number }> {
  const invalid = (): RegistryClientError => new RegistryClientError('LINK_INPUT_INVALID');
  let sub: string;
  try {
    const claims = receiptClaimsSchema.parse(readPayload(input.receipt));
    if (claims.kind !== 'user') throw invalid();
    sub = claims.sub;
  } catch {
    throw invalid();
  }
  if (input.earlierHops.length > MAX_HOPS - 1) throw invalid();
  const proof = input.proof;
  if (!proof || !(BIND_METHODS as readonly string[]).includes(proof.m) || (proof.m === 'apple') !== (typeof proof.team === 'string' && proof.team !== '') || (proof.team !== undefined && (proof.team.length < 1 || proof.team.length > MAX_TEAM))) throw invalid();
  const now = input.now ?? new Date();
  const hop = await buildHop({ issuer: input.issuer, kid: input.kid, privateKey: input.privateKey, audience: input.audience, sub, receipt: input.receipt, now }).catch(() => {
    throw invalid();
  });
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + LINK_LIFETIME_SECONDS;
  const jti = randomBytes(16).toString('base64url');
  let d: string;
  try {
    d = bindDigest({ jti, m: proof.m, value: proof.value });
  } catch {
    throw invalid();
  }
  const bind = proof.m === 'apple' ? { m: proof.m, d, team: proof.team } : { m: proof.m, d };
  const claims = { v: 1, iss: input.issuer, aud: input.audience, iat, exp, jti, receipt: input.receipt, hops: [...input.earlierHops, hop], bind };
  const token = await new CompactSign(new TextEncoder().encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: 'EdDSA', typ: TYP.link, kid: input.kid })
    .sign(input.privateKey);
  if (token.length > MAX_LINK_TOKEN) throw invalid();
  return { token, jti, exp };
}
