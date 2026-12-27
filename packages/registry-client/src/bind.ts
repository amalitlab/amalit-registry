/**
 * The salted digest of the proof of the same person (plan A6, P-7; QAIK = yes, Holger 2026-12-27). The link carries `d`, never the
 * address or the provider's account id: `d` binds the proof to this one link (the `jti` is in it) and hides nothing, since anyone
 * who can guess the value can check it: **a link is as sensitive as the guess space of its value** (an email address or an account
 * id that is guessed can be tested against it), so a link is not logged or shown. The issuing server builds it with `buildLink`; the server that receives the link
 * recomputes it from the proof the person gives there, and compares.
 */
import { createHash } from 'node:crypto';
import { RegistryClientError } from './errors.js';
import { BIND_METHODS, type BindMethod } from './schemas.js';

/** The first line of the hashed text: a domain tag and a version, so no other use of SHA-256 here can collide with it and a later format is a clean break. */
const DOMAIN = 'amalit-bind-v1';

/** A link's `jti`: 16 random bytes in base64url. Any other shape is refused, so the newline-joined fields cannot be confused. */
const JTI = /^[A-Za-z0-9_-]{22}$/;

export interface BindDigestInput {
  jti: string;
  m: BindMethod;
  /** The provider's account id, or the email address. */
  value: string;
}

/**
 * `base64url(SHA-256("amalit-bind-v1\n" + jti + "\n" + m + "\n" + value))` over UTF-8 bytes. The value of an `email` is trimmed and
 * lower-cased first (so the bind is case-insensitive, and an address typed in another Unicode form gives another digest, which
 * fails closed); any other value is used as given. The developer team of an `apple` proof is not in it: it is in the signed claim. The fields are joined by a newline: the `jti` has no newline (it is 22 base64url characters,
 * or the call is refused) and the method is one of four words, so the only free field is the last and one input cannot give
 * another's digest.
 * Throws `RegistryClientError('BIND_INPUT_INVALID')`, holding none of the input, for an unknown method, a `jti` that is not 22
 * base64url characters, or an empty value.
 */
export function bindDigest(input: BindDigestInput): string {
  const { jti, m } = input;
  if (typeof jti !== 'string' || !JTI.test(jti) || !(BIND_METHODS as readonly string[]).includes(m) || typeof input.value !== 'string') {
    throw new RegistryClientError('BIND_INPUT_INVALID');
  }
  const value = m === 'email' ? input.value.trim().toLowerCase() : input.value;
  if (value === '') throw new RegistryClientError('BIND_INPUT_INVALID');
  return createHash('sha256').update(`${DOMAIN}\n${jti}\n${m}\n${value}`, 'utf8').digest('base64url');
}

/**
 * True if `proof` is the one the link's `bind` was built from: it recomputes `d` with the link's own `jti` and compares. The receiving
 * server calls this with what the person gives it, so the comparison has one implementation (check 8 reads only the shape and the
 * kind, so a server that forgets this accepts any proof). It also compares the method, and the team for `apple`: pass the receiving
 * server's own accepted team (`accepts.appleTeam`), never a team the person supplies; a call without it is false for every Apple
 * link. A missing or malformed `proof` is false.
 */
export function matchesBind(verified: { jti: string; bind: { m: BindMethod; d: string; team?: string } }, proof: { m: BindMethod; value: string; team?: string }): boolean {
  try {
    if (proof.m !== verified.bind.m || proof.team !== verified.bind.team) return false;
    return bindDigest({ jti: verified.jti, m: proof.m, value: proof.value }) === verified.bind.d;
  } catch {
    return false;
  }
}
