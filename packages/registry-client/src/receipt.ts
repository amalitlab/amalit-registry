/**
 * The receipt (plan A6, D-2026-12-25-003): a compact JWS the registry signs with ES256, and that does not expire
 * (D-2026-12-25-011, P-1). `verifyReceipt` checks a receipt against the registry's keys as the directory gives them;
 * `receiptHash` names one in a hop.
 */
import { createHash } from 'node:crypto';
import { calculateJwkThumbprint, compactVerify, decodeProtectedHeader, importJWK, type JWK } from 'jose';
import { z } from 'zod';
import { RegistryClientError } from './errors.js';
import { TYP } from './typ.js';

export interface RegistryKeyView {
  kid: string;
  publicJwk: JWK;
  state: 'current' | 'verify_only' | 'reissue_only' | 'revoked';
}

export interface ReceiptClaims {
  v: 1;
  iss: string;
  name: string;
  kind: 'user' | 'org';
  sub?: string;
  holder: { server: string; kid: string };
}

/** Three base64url segments, and no longer than any receipt can be. */
const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_TOKEN = 4096;

/** The root pattern of a name (`chk_handles_name_root`), and the shape of an identity id (`chk_identities_id`). */
const NAME_ROOT = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const ID = /^[0-9a-f]{32}$/;
/** A server's id (`chk_servers_id`) and a key id: an RFC 7638 SHA-256 thumbprint in base64url. */
const SERVER_ID = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
const KID = /^[A-Za-z0-9_-]{43}$/;

// The name is judged by its shape only (settled at the gate of #4): the rules for taking a name, reserved words and
// `tmp-`, do not apply to a name already held.
const name = z.string().regex(NAME_ROOT).refine((v) => !ID.test(v));
const holder = z.strictObject({ server: z.string().regex(SERVER_ID), kid: z.string().regex(KID) });
const base = { v: z.literal(1), iss: z.string().min(1), name, holder };
const claimsSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('user'), sub: z.string().regex(ID) }),
  z.strictObject({ ...base, kind: z.literal('org') }),
]);

const HEADER_MEMBERS = 'alg,kid,typ';
/** Half the order of P-256: an S above it is the other form of a signature with the low S, and is refused. */
const HALF_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n / 2n;

/**
 * One receipt has one form, so its {@link receiptHash} is unique (a hop names its receipt by it, and a receipt never
 * expires). The header and the payload cannot be changed without breaking the signature, which covers their ASCII;
 * the signature segment could be, by an unused bit of its base64url or by giving S as n - S. Both are refused: the
 * segment must be the canonical base64url of exactly 64 bytes, and S must be low.
 */
function isCanonicalSignature(segment: string): boolean {
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== segment) return false;
  return BigInt(`0x${bytes.subarray(32).toString('hex')}`) <= HALF_N;
}
const ACCEPTED_STATES: ReadonlySet<RegistryKeyView['state']> = new Set(['current', 'verify_only']);

function invalid(): RegistryClientError {
  return new RegistryClientError('RECEIPT_INVALID');
}

/** `{ kty, crv, x, y }` of a P-256 public key, or null. Anything else the JWK holds is dropped. */
function publicP256(jwk: JWK): JWK | null {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

/**
 * Throws RegistryClientError('RECEIPT_INVALID') unless every check passes. In this order: the header is exactly
 * `{ alg, typ, kid }`, `typ` is `amalit-receipt+jwt` and `alg` is `ES256`; `kid` names exactly one key in `keys`, in
 * state `current` or `verify_only`, whose RFC 7638 thumbprint it is; the signature verifies (ES256 only); the payload
 * has the shape of {@link ReceiptClaims} and nothing more; `iss` equals `opts.issuer` when given. Before all of them,
 * the signature must be in its one canonical form (low S, canonical base64url).
 *
 * `opts.issuer` is optional as the plan sketches it: without it any `iss` is accepted, and only the signature binds
 * the receipt to the registry's keys. A server that knows its registry's address should pass it.
 */
export async function verifyReceipt(token: string, keys: readonly RegistryKeyView[], opts: { issuer?: string } = {}): Promise<ReceiptClaims> {
  try {
    return await check(token, keys, opts);
  } catch {
    // Whatever failed, jose's or zod's error included, the caller gets the code and nothing of the token.
    throw invalid();
  }
}

async function check(token: string, keys: readonly RegistryKeyView[], opts: { issuer?: string }): Promise<ReceiptClaims> {
  if (typeof token !== 'string' || token.length > MAX_TOKEN || !COMPACT.test(token)) throw invalid();
  if (!isCanonicalSignature(token.split('.')[2]!)) throw invalid();

  const header = decodeProtectedHeader(token);
  if (Object.keys(header).sort().join(',') !== HEADER_MEMBERS) throw invalid();
  if (header.typ !== TYP.receipt || header.alg !== 'ES256' || typeof header.kid !== 'string') throw invalid();

  const named = keys.filter((k) => k.kid === header.kid);
  if (named.length !== 1 || !ACCEPTED_STATES.has(named[0]!.state)) throw invalid();
  const jwk = publicP256(named[0]!.publicJwk);
  if (!jwk || (await calculateJwkThumbprint(jwk, 'sha256')) !== header.kid) throw invalid();

  const key = await importJWK(jwk, 'ES256');
  const { payload } = await compactVerify(token, key, { algorithms: ['ES256'] });

  const parsed = claimsSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)));
  if (!parsed.success) throw invalid();
  const claims = parsed.data as ReceiptClaims;
  if (opts.issuer !== undefined && claims.iss !== opts.issuer) throw invalid();
  return claims;
}

/**
 * base64url (no padding) of the SHA-256 of the token's ASCII bytes: how a hop names its receipt (`rcpt`). The encoding
 * is a choice of #4; the plan says "sha256 of the receipt". Text that is not a compact token is refused. Hash a
 * receipt `verifyReceipt` accepted: only then is it in its one form, and the hash unique.
 */
export function receiptHash(token: string): string {
  if (typeof token !== 'string' || token.length > MAX_TOKEN || !COMPACT.test(token)) throw invalid();
  return createHash('sha256').update(token, 'ascii').digest('base64url');
}
