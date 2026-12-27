/**
 * The salted digest of the proof of the same person (plan A6, P-7; QAIK = yes, Holger 2026-12-27). The link carries `d`, never the
 * address or the provider's account id: `d` binds the proof to this one link (the `jti` is in it) and hides nothing, since anyone
 * who can guess the value can check it. The issuing server builds it with `buildLink`; the server that receives the link
 * recomputes it from the proof the person gives there, and compares.
 */
import { createHash } from 'node:crypto';
import { RegistryClientError } from './errors.js';
import { BIND_METHODS, type BindMethod } from './schemas.js';

export interface BindDigestInput {
  jti: string;
  m: BindMethod;
  /** The provider's account id, or the email address. */
  value: string;
}

/**
 * `base64url(SHA-256(jti + "\n" + m + "\n" + value))` over UTF-8 bytes. The value of an `email` is trimmed and lower-cased first;
 * any other value is used as given. The fields are joined by a newline, and an empty one is refused, so one cannot run into
 * another by a newline in the value alone (a method is never a newline-free guess: it must be one of four words).
 * Throws `RegistryClientError('BIND_INPUT_INVALID')`, holding none of the input, for an unknown method, an empty `jti` or an empty value.
 */
export function bindDigest(input: BindDigestInput): string {
  const { jti, m } = input;
  if (typeof jti !== 'string' || jti === '' || !(BIND_METHODS as readonly string[]).includes(m) || typeof input.value !== 'string') {
    throw new RegistryClientError('BIND_INPUT_INVALID');
  }
  const value = m === 'email' ? input.value.trim().toLowerCase() : input.value;
  if (value === '') throw new RegistryClientError('BIND_INPUT_INVALID');
  return createHash('sha256').update(`${jti}\n${m}\n${value}`, 'utf8').digest('base64url');
}
