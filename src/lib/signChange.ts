/**
 * The change token (plan A6, D-2026-12-25-010, R8b amalit-registry#14): what the registry signs once per change and pushes, the
 * same token, to every joined server. `ES256`, `typ` `amalit-change+jwt`, and exactly five claims, `{ v: 1, iss, seq, id, change }`.
 * It has no audience and no expiry, by design: a server drops any `seq` at or below its cursor.
 *
 * The claims are checked as `@amalit/registry-client`'s `verifyChange` checks them, so the registry never signs what a server would
 * refuse. Only a real change is signed here (`suspended` or `lifted`); the no-op kind is not part of this job. A token is never
 * logged (U5). Refuses with `INTERNAL` and signs nothing for a claim that is not exactly this shape.
 */
import { z } from 'zod';
import { RegistryError } from './errors.js';
import { signCompactEs256 } from './signCompact.js';
import type { DigestSigner } from './signer.js';

export const CHANGE_TYP = 'amalit-change+jwt';

const claimsSchema = z.strictObject({
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  id: z.string().regex(/^[0-9a-f]{32}$/),
  change: z.enum(['suspended', 'lifted']),
});

export interface ChangeInput {
  seq: number;
  id: string;
  change: 'suspended' | 'lifted';
}

export async function signChange(signer: DigestSigner, issuer: string, change: ChangeInput): Promise<string> {
  const parsed = claimsSchema.safeParse(change);
  if (!parsed.success || typeof issuer !== 'string' || issuer === '') throw new RegistryError('INTERNAL');
  const c = parsed.data;
  return signCompactEs256({ typ: CHANGE_TYP, kid: signer.kid }, { v: 1, iss: issuer, seq: c.seq, id: c.id, change: c.change }, signer);
}

/**
 * The no-op token (R14a, amalit-registry#21, the delta "the push at the open"; schema `{ v, iss, seq, change: "noop" }`): it names no identity
 * and takes no number of its own, its `seq` is the feed's LAST number at the time, so a server applies nothing and its cursor never moves
 * (`stepOf`). It is never a row of `identity_changes` and never stored in `change_tokens`: a no-op built on that table would return the
 * old-key token of the real change at that `seq` (Riana's P3-1), and no server would fetch the directory.
 */
export async function signNoop(signer: DigestSigner, issuer: string, seq: number): Promise<string> {
  if (!Number.isSafeInteger(seq) || seq < 0 || typeof issuer !== 'string' || issuer === '') throw new RegistryError('INTERNAL');
  return signCompactEs256({ typ: CHANGE_TYP, kid: signer.kid }, { v: 1, iss: issuer, seq, change: 'noop' }, signer);
}
