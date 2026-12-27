/**
 * The claims of the signed formats (plan A6), as strict `zod` schemas: an unknown claim fails. The receipt's schema lives here
 * (moved from `receipt.ts`); the hop, the link and the change are new (amalit-registry#12). The `bind` claim of the link is
 * read at check 8 (it must be one entry), so the link's own schema lets it through as it is and `bindClaimSchema` reads it.
 */
import { z } from 'zod';

/** The root pattern of a name (`chk_handles_name_root`), and the shape of an identity id (`chk_identities_id`). */
const NAME_ROOT = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
export const ID = /^[0-9a-f]{32}$/;
/** A server's id (`chk_servers_id`) and a key id: an RFC 7638 SHA-256 thumbprint in base64url. */
export const SERVER_ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
export const KID = /^[A-Za-z0-9_-]{43}$/;
/** The SHA-256 of a receipt, in base64url (`receiptHash`), and a `jti`: 16 random bytes in base64url. */
const HASH = /^[A-Za-z0-9_-]{43}$/;
const JTI = /^[A-Za-z0-9_-]{22}$/;

// The name is judged by its shape only (settled at the gate of #4): the rules for taking a name, reserved words and
// `tmp-`, do not apply to a name already held.
const name = z.string().regex(NAME_ROOT).refine((v) => !ID.test(v));
const holder = z.strictObject({ server: z.string().regex(SERVER_ID), kid: z.string().regex(KID) });
const receiptBase = { v: z.literal(1), iss: z.string().min(1), name, holder };
export const receiptClaimsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...receiptBase, kind: z.literal('user'), sub: z.string().regex(ID) }),
  z.strictObject({ ...receiptBase, kind: z.literal('org') }),
]);

const seconds = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** `{ v, iss, aud, sub, rcpt, iat }`: one server hands the person on to the next. No `exp`: an old hop stays checkable. */
export const hopClaimsSchema = z.strictObject({
  v: z.literal(1),
  iss: z.string().regex(SERVER_ID),
  aud: z.string().regex(SERVER_ID),
  sub: z.string().regex(ID),
  rcpt: z.string().regex(HASH),
  iat: seconds,
});

/**
 * `{ v, iss, aud, iat, exp, jti, receipt, hops }`. The number of hops is not bounded here: check 4 of `verifyLink` refuses
 * none and more than 8, so a link with nine says check 4 and not check 1.
 */
export const linkClaimsSchema = z.strictObject({
  v: z.literal(1),
  iss: z.string().regex(SERVER_ID),
  aud: z.string().regex(SERVER_ID),
  iat: seconds,
  exp: seconds,
  jti: z.string().regex(JTI),
  receipt: z.string(),
  hops: z.array(z.string()),
  /** One proof of the same person; read by check 8 with {@link bindClaimSchema}, so a bad one says check 8 and not check 1. */
  bind: z.unknown().optional(),
});

/**
 * `{ v, iss, seq, id, change }` for a real change, and `{ v, iss, seq, change: "noop" }` for the no-op kind: it names no
 * identity and takes no number of its own (its `seq` is the feed's last number at the time), so a caller applies nothing, and a no-op never moves its cursor (`seqStep` with `noop`). The
 * registry sends one at `reissue-open` so that every server learns of a new key from the push (plan F3(b), R14). The kind is
 * in the format now so that the first published package already accepts it.
 */
export const changeClaimsSchema = z.discriminatedUnion('change', [
  z.strictObject({ v: z.literal(1), iss: z.string().min(1), seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), id: z.string().regex(ID), change: z.literal('suspended') }),
  z.strictObject({ v: z.literal(1), iss: z.string().min(1), seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), id: z.string().regex(ID), change: z.literal('lifted') }),
  z.strictObject({ v: z.literal(1), iss: z.string().min(1), seq: seconds, change: z.literal('noop') }),
]);

/** The longest an Apple developer team may be, in characters (the plan names no format). */
export const MAX_TEAM = 64;

/** The ways a person can prove they are the same person at the issuing server (plan A6). */
export const BIND_METHODS = ['google', 'github', 'apple', 'email'] as const;
export type BindMethod = (typeof BIND_METHODS)[number];

/**
 * `{ m, d, team? }`: the one sign-in the person picked (`m`), the salted digest of it (`d`: 43 base64url characters, see
 * `bindDigest`), and for `apple` only the issuer's developer team. Strict: another member, a second entry or a `team` on a
 * method other than `apple` fails.
 */
export const bindClaimSchema = z
  .strictObject({
    m: z.enum(BIND_METHODS),
    d: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    team: z.string().min(1).max(MAX_TEAM).optional(),
  })
  .refine((b) => (b.m === 'apple') === (b.team !== undefined));

export type BindClaim = z.infer<typeof bindClaimSchema>;
export type HopClaims = z.infer<typeof hopClaimsSchema>;
export type LinkClaims = z.infer<typeof linkClaimsSchema>;
export type ChangeClaims = z.infer<typeof changeClaimsSchema>;
