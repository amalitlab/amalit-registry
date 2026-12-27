/**
 * The change token (plan A6, D-2026-12-25-010): a compact JWS, `typ` `amalit-change+jwt`, `ES256`, that the registry signs for
 * each change of an identity's state and pushes to the joined servers. `verifyChange` checks one; `seqStep` says what a server
 * does with its number.
 */
import { RegistryClientError } from './errors.js';
import type { RegistryKeyView } from './receipt.js';
import { changeClaimsSchema } from './schemas.js';
import { TYP } from './typ.js';
import { COMPACT, isCanonicalSignature64, isLowS, MAX_CHANGE_TOKEN, publicP256, readHeader, readPayload, verifySignature } from './tokens.js';

/** A real change names an identity; the no-op kind (see `schemas.ts`) names none and applies nothing. */
export type VerifiedChange = { seq: number; id: string; change: 'suspended' | 'lifted' } | { seq: number; change: 'noop' };

const ACCEPTED: ReadonlySet<RegistryKeyView['state']> = new Set(['current', 'verify_only']);

/**
 * Throws `RegistryClientError('CHANGE_INVALID')` unless: the header is exactly `{ alg, typ, kid }` with `typ`
 * `amalit-change+jwt` and `alg` `ES256`; `kid` names exactly one key in `registryKeys`, in state `current` or `verify_only`,
 * whose thumbprint it is; the signature verifies; the payload has the shape of a change and nothing more; and `iss` equals
 * `opts.issuer` when given (a server that knows the registry's address should pass it). When the `kid` is in no key at all the
 * error also has `unknownKid: true`, so the caller can fetch the directory once and try again; a `kid` of a key in another state
 * does not set it. `unknownKid` is set before the signature is read, as nothing can be checked without the key: unsigned
 * garbage with an unknown `kid` can make a caller fetch the directory, so the caller limits those fetches.
 */
export async function verifyChange(token: string, registryKeys: readonly RegistryKeyView[], opts: { issuer?: string } = {}): Promise<VerifiedChange> {
  let kid: string;
  try {
    if (typeof token !== 'string' || token.length > MAX_CHANGE_TOKEN || !COMPACT.test(token)) throw new Error('shape');
    const segment = token.split('.')[2]!;
    if (!isCanonicalSignature64(segment) || !isLowS(segment)) throw new Error('signature');
    kid = readHeader(token, TYP.change, 'ES256');
  } catch {
    throw new RegistryClientError('CHANGE_INVALID');
  }
  const named = registryKeys.filter((k) => k.kid === kid);
  if (named.length === 0) throw new RegistryClientError('CHANGE_INVALID', { unknownKid: true });
  try {
    if (named.length !== 1 || !ACCEPTED.has(named[0]!.state)) throw new Error('key');
    const jwk = publicP256(named[0]!.publicJwk);
    if (!jwk) throw new Error('key');
    await verifySignature(token, jwk, kid, 'ES256');
    const claims = changeClaimsSchema.parse(readPayload(token));
    if (opts.issuer !== undefined && claims.iss !== opts.issuer) throw new Error('issuer');
    return claims.change === 'noop' ? { seq: claims.seq, change: 'noop' } : { seq: claims.seq, id: claims.id, change: claims.change };
  } catch {
    throw new RegistryClientError('CHANGE_INVALID');
  }
}

/**
 * What a server does with a change of number `seq` when the last one it applied is `cursor`: at or below the cursor, `skip` (it
 * has it); the cursor plus one, `apply`; higher, `gap` (it missed some: fetch the feed from the cursor).
 *
 * **`seqStep` is for pushed changes only.** A pulled answer (the feed from the cursor) is complete: its changes are applied in order, whatever
 * numbers are missing between them, because the registry returns every change after the cursor, so a missing number was never issued or
 * was lost in a restore (after one, the operator raises the feed number past every server's position, R12b).
 *
 * **A no-op (`{ noop: true }`) is never applied and never moves the cursor.** It carries the feed's last number, not a number of its
 * own: a server at cursor 41 that missed change 42 and then receives a no-op numbered 42 has not seen 42, and `apply` would make it
 * set its cursor to 42 and lose a suspension. So for a no-op the answer is `skip` at or below the cursor and `gap` above it, and the
 * caller applies nothing either way. Pass `{ noop: true }` when `verifyChange` answered `change: 'noop'`.
 * Prefer {@link stepOf}, which takes the `verifyChange` answer and so cannot forget the no-op.
 */
export function seqStep(seq: number, cursor: number, opts: { noop?: boolean } = {}): 'skip' | 'apply' | 'gap' {
  if (seq <= cursor) return 'skip';
  if (opts.noop) return 'gap';
  return seq === cursor + 1 ? 'apply' : 'gap';
}

/** {@link seqStep} for a verified change: the safe call, a no-op is never `apply`. */
export function stepOf(change: VerifiedChange, cursor: number): 'skip' | 'apply' | 'gap' {
  return seqStep(change.seq, cursor, { noop: change.change === 'noop' });
}
