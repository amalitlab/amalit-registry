/**
 * The receipt (plan A6, D-2026-12-25-003): what the registry signs to say a name is held. It has no `iat` and no
 * `exp`: a receipt does not expire (D-2026-12-25-011, P-1), and the registry keeps no time a name was taken. This
 * slice builds the format; when a receipt is issued is R5b. A receipt is never logged, stored readable or put in a
 * message (U5, U6).
 *
 * The claims are checked as `@amalit/registry-client`'s `verifyReceipt` checks them, so the registry never signs what
 * a server would refuse; `src/lib/receipt.test.ts` proves the two agree. The signer keeps its own copy of the rules so that it
 * refuses before it signs; since R6 the image builds the package and `confirmName` imports `verifyReceipt` from it to check a
 * rename's previous receipt, so the two copies are held together by that test and not by a missing build.
 */
import { z } from 'zod';
import { RegistryError } from './errors.js';
import { signCompactEs256 } from './signCompact.js';
import type { DigestSigner } from './signer.js';

export const RECEIPT_TYP = 'amalit-receipt+jwt';

const NAME_ROOT = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const ID = /^[0-9a-f]{32}$/;
const SERVER_ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
const KID = /^[A-Za-z0-9_-]{43}$/;

const name = z.string().regex(NAME_ROOT).refine((v) => !ID.test(v));
const holder = z.strictObject({ server: z.string().regex(SERVER_ID), kid: z.string().regex(KID) });
const claimsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ name, kind: z.literal('user'), sub: z.string().regex(ID), holder }),
  z.strictObject({ name, kind: z.literal('org'), holder }),
]);

export interface ReceiptInput {
  name: string;
  kind: 'user' | 'org';
  /** Required for `user`, refused for `org`. */
  sub?: string;
  holder: { server: string; kid: string };
}

/**
 * Signs a receipt. It adds `v: 1` and `iss` (the registry's public address, `config.publicUrl`; a parameter, not read
 * from a global). Refuses claims that are not exactly the receipt's shape with `INTERNAL`, and signs nothing then.
 */
export async function signReceipt(signer: DigestSigner, issuer: string, claims: ReceiptInput): Promise<string> {
  const parsed = claimsSchema.safeParse(claims);
  if (!parsed.success || typeof issuer !== 'string' || issuer === '') throw new RegistryError('INTERNAL');
  const c = parsed.data;
  const held = { server: c.holder.server, kid: c.holder.kid };
  const payload =
    c.kind === 'user'
      ? { v: 1, iss: issuer, name: c.name, kind: 'user', sub: c.sub, holder: held }
      : { v: 1, iss: issuer, name: c.name, kind: 'org', holder: held };
  return signCompactEs256({ typ: RECEIPT_TYP, kid: signer.kid }, payload, signer);
}
