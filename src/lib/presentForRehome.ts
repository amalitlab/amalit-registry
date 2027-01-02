/**
 * `presentForRehome` (R15, amalit-registry#23; plan R15): a joined server B presents the receipt of a person whose holder X is revoked, with
 * the chain of hops B stored. The registry checks both and NOTES the name beside B; the operator decides (`settleRehomeNote`); B calls again
 * and, once its note is `approved`, is answered with a NEW receipt: the same name and id, B as holder.
 *
 * One transaction. The run row is read `FOR SHARE` first, so a settle or a close (`FOR UPDATE`) and a present are serialised: a present
 * cannot write a note after the close deleted them, nor beside a settle that has read the notes.
 *
 * The checks, in this order; a failure answers its code and writes nothing:
 *  1 a run is open, else `REHOME_CLOSED`;
 *  2 the receipt verifies under a registry key `current` or `verify_only` (the shared `verifyReceipt`, one verifier), and is a user's
 *    (an org's receipt has no chain), else `RECEIPT_INVALID`;
 *  3 the receipt's holder is the run's X, else `REHOME_CLOSED` (#180): a user's receipt that verified, for a run that is another server's, gets
 *    the answer for "no run is open", in status and body. It does not say whose run is open. It costs a key read and a verify more than the
 *    no-run answer, so a holder of a verified receipt can tell the two apart by time (about 1 ms measured), and learns only that some run is open;
 *  (Check 1 is before 2 and always was: a receipt that does not verify gets `REHOME_CLOSED` when no run is open and `RECEIPT_INVALID` during
 *  one, so anyone who can reach the route can tell whether a run is open. The client suite's "outside a run the route answers `REHOME_CLOSED`,
 *  whatever the body holds" pins it. What #180 hides is whose run it is; that some run is open is not hidden, from anyone who can send a bad receipt and then a good one.)
 *  4 the name is `active`, else `RECEIPT_STALE`;
 *  5 the chain (this file's {@link checkChain}, because `verifyChain` of the package refuses a revoked server and key, which is X's case);
 *  6 time: every hop's `iat` and `storedAt` precede X's `servers.revoked_at`, the database's record, else `RECEIPT_INVALID`;
 *  (7 the caller is `joined`: `requireServer` has seen to it.)
 *
 * `storedAt` is B's own statement: it filters honest mistakes, not a lying server. A hop made later with X's stolen key can be backdated and
 * cannot be told from a real one; the control is that B is joined and that the operator judges every note.
 *
 * U4, U5: no name, id or receipt in a log line, an error or an event; the registry notes the name and the server and nothing else. No row
 * of `identities` is read or written (the name's `handles` row is read for its state only).
 */
import { compactVerify, decodeProtectedHeader, importJWK, type JWK } from 'jose';
import { hopClaimsSchema, receiptHash, verifyReceipt, type ReceiptClaims, type RegistryKeyView } from '@amalit/registry-client';
import type { Prisma, PrismaClient } from '../generated/prisma/index.js';
import { RegistryError } from './errors.js';
import { signReceipt } from './receipt.js';
import type { DigestSigner } from './signer.js';

export const MAX_HOPS = 8;
const HOP_TYP = 'amalit-hop+jwt';
const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_HOP_TOKEN = 1024;
const MAX_RECEIPT = 4096;

export interface RehomeDeps {
  db: PrismaClient;
  signer: DigestSigner;
  issuer: string;
}

export interface RehomeInput {
  /** B: the joined server that signed this request, with the key it signed with. */
  caller: { serverId: string; kid: string };
  receipt: string;
  hops: string[];
  /** ISO time B stored the chain. */
  storedAt: string;
}

export type RehomeAnswer = { status: 'noted' | 'review' | 'refused' } | { status: 'issued'; receipt: string };

const invalid = (): RegistryError => new RegistryError('RECEIPT_INVALID');

export async function presentForRehome(deps: RehomeDeps, input: RehomeInput): Promise<RehomeAnswer> {
  return deps.db.$transaction((tx) => present(tx, deps, input));
}

async function present(tx: Prisma.TransactionClient, deps: RehomeDeps, input: RehomeInput): Promise<RehomeAnswer> {
  const { receipt, hops, caller } = input;
  // Shape first, before any database read: a body the route's schema should have refused.
  if (typeof receipt !== 'string' || receipt.length > MAX_RECEIPT || !Array.isArray(hops) || typeof input.storedAt !== 'string') throw new RegistryError('BAD_REQUEST');

  const run = (await tx.$queryRaw<{ server_id: string }[]>`SELECT server_id FROM rehome_runs FOR SHARE`)[0];
  if (!run) throw new RegistryError('REHOME_CLOSED');
  const x = run.server_id;

  const keys = await tx.registryKey.findMany();
  const view: RegistryKeyView[] = keys.map((k) => ({ kid: k.kid, publicJwk: k.publicJwk as RegistryKeyView['publicJwk'], state: k.state as RegistryKeyView['state'] }));
  let claims: ReceiptClaims;
  try {
    claims = await verifyReceipt(receipt, view, { issuer: deps.issuer });
  } catch {
    throw invalid();
  }
  if (claims.kind !== 'user' || claims.sub === undefined) throw invalid();
  if (claims.holder.server !== x) throw new RegistryError('REHOME_CLOSED');

  const active = await tx.$queryRaw<{ one: number }[]>`SELECT 1 AS one FROM handles WHERE name = ${claims.name} AND state = 'active'`;
  if (active.length === 0) throw new RegistryError('RECEIPT_STALE');

  const parsed = await checkChain(tx, { x, receipt, claims, hops, callerId: caller.serverId });

  // Time: the database's `revoked_at` is the one clock. Strictly before, for every hop and for `storedAt`.
  const stamp = Date.parse(input.storedAt);
  if (!Number.isFinite(stamp) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(input.storedAt)) throw new RegistryError('BAD_REQUEST');
  const iats = parsed.map((h) => h.iat);
  const [{ ok }] = await tx.$queryRaw<{ ok: boolean }[]>`
    SELECT (s.revoked_at IS NOT NULL
      AND ${new Date(stamp)}::timestamptz < s.revoked_at
      AND NOT EXISTS (SELECT 1 FROM unnest(${iats}::bigint[]) AS t(iat) WHERE to_timestamp(t.iat) >= s.revoked_at)) AS ok
    FROM servers s WHERE s.id = ${x}`;
  if (!ok) throw invalid();

  return noteAndAnswer(tx, deps, { name: claims.name, sub: claims.sub, caller });
}

interface ParsedHop {
  iss: string;
  aud: string;
  iat: number;
}

/**
 * Check 5: 1 to 8 hops; the first hop's issuer is X; each `aud` is the next `iss`; the last `aud` is the caller; each hop names the receipt's
 * `sub` and its hash; each signature verifies under a key that belongs to the hop's `iss` in `server_keys`. X's keys are `revoked` by now and
 * are accepted for X's hops; every other key must not be `revoked`, and no other server of the chain may be `revoked` (a `suspended` one may).
 * A chain may name a server twice: each hop is checked on its own. Any failure is `RECEIPT_INVALID`, with nothing of the hop in it.
 */
async function checkChain(tx: Prisma.TransactionClient, o: { x: string; receipt: string; claims: ReceiptClaims; hops: string[]; callerId: string }): Promise<ParsedHop[]> {
  const { hops } = o;
  if (hops.length < 1 || hops.length > MAX_HOPS) throw invalid();
  let rcpt: string;
  try {
    rcpt = receiptHash(o.receipt);
  } catch {
    throw invalid();
  }
  const out: Array<ParsedHop & { token: string; kid: string }> = [];
  for (const token of hops) {
    if (typeof token !== 'string' || token.length > MAX_HOP_TOKEN || !COMPACT.test(token)) throw invalid();
    let header: ReturnType<typeof decodeProtectedHeader>;
    let claims: ReturnType<typeof hopClaimsSchema.parse>;
    try {
      header = decodeProtectedHeader(token);
      claims = hopClaimsSchema.parse(JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')));
    } catch {
      throw invalid();
    }
    const headerKeys = Object.keys(header).sort().join(',');
    if (header.typ !== HOP_TYP || header.alg !== 'EdDSA' || typeof header.kid !== 'string' || headerKeys !== 'alg,kid,typ') throw invalid();
    if (claims.sub !== o.claims.sub || claims.rcpt !== rcpt) throw invalid();
    out.push({ token, kid: header.kid, iss: claims.iss, aud: claims.aud, iat: claims.iat });
  }
  if (out[0]!.iss !== o.x) throw invalid();
  for (let i = 0; i + 1 < out.length; i++) if (out[i]!.aud !== out[i + 1]!.iss) throw invalid();
  if (out[out.length - 1]!.aud !== o.callerId) throw invalid();

  for (const hop of out) {
    const key = await tx.serverKey.findUnique({ where: { kid: hop.kid } });
    if (!key || key.serverId !== hop.iss) throw invalid();
    if (hop.iss === o.x) {
      // A key of X revoked BEFORE X was is distrusted already (perhaps stolen: a hop's `iat` is the key holder's word). Revoking X sets both
      // times to one instant, so keys revoked with X pass. A key of X with no `revoked_at` is refused too.
      const [{ ok }] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT (k.revoked_at IS NOT NULL AND s.revoked_at IS NOT NULL AND k.revoked_at >= s.revoked_at) AS ok
        FROM server_keys k JOIN servers s ON s.id = k.server_id WHERE k.kid = ${hop.kid} AND s.id = ${o.x}`;
      if (!ok) throw invalid();
    } else {
      if (key.state === 'revoked') throw invalid();
      const server = await tx.server.findUnique({ where: { id: hop.iss }, select: { state: true } });
      if (!server || server.state === 'revoked') throw invalid();
    }
    try {
      const jwk = key.publicJwk as JWK;
      if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') throw new Error('key');
      await compactVerify(hop.token, await importJWK({ kty: 'OKP', crv: 'Ed25519', x: jwk.x }, 'EdDSA'), { algorithms: ['EdDSA'] });
    } catch {
      throw invalid();
    }
  }
  return out.map(({ iss, aud, iat }) => ({ iss, aud, iat }));
}

/**
 * Upserts B's note and answers by its verdict. A name noted by another server too puts both in `review`; a name another server's note
 * already has APPROVED is `refused` for the latecomer; a note the operator already settled keeps its verdict.
 */
async function noteAndAnswer(tx: Prisma.TransactionClient, deps: RehomeDeps, o: { name: string; sub: string; caller: { serverId: string; kid: string } }): Promise<RehomeAnswer> {
  const { name, caller } = o;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`rehome-name:${name}`}, 0))`;
  const created = (await tx.$executeRaw`INSERT INTO rehome_notes (name, server_id) VALUES (${name}, ${caller.serverId}) ON CONFLICT (name, server_id) DO NOTHING`) === 1;
  const others = await tx.rehomeNote.findMany({ where: { name, serverId: { not: caller.serverId } }, select: { verdict: true } });
  if (created && others.some((n) => n.verdict === 'approved')) {
    await tx.rehomeNote.update({ where: { name_serverId: { name, serverId: caller.serverId } }, data: { verdict: 'refused' } });
  } else if (others.some((n) => n.verdict !== 'refused')) {
    // Two servers hold the name: neither is issued before the operator reviews. A settled note keeps its verdict.
    await tx.rehomeNote.updateMany({ where: { name, verdict: 'noted' }, data: { verdict: 'review' } });
  }
  const mine = await tx.rehomeNote.findUniqueOrThrow({ where: { name_serverId: { name, serverId: caller.serverId } } });
  if (mine.verdict === 'approved') {
    const receipt = await signReceipt(deps.signer, deps.issuer, { name, kind: 'user', sub: o.sub, holder: { server: caller.serverId, kid: caller.kid } });
    return { status: 'issued', receipt };
  }
  return { status: mine.verdict === 'review' ? 'review' : mine.verdict === 'refused' ? 'refused' : 'noted' };
}
