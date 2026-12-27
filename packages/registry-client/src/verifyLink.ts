/**
 * How a server checks a link (plan A6, D-2026-12-25-003, -007). `verifyLink` runs the checks in their order and throws
 * `RegistryClientError('LINK_INVALID')` with `check`, the number of the one that failed, for the server's own log and tests: it is
 * not for the person (U5: no name, id or token in an error). A directory copy that is too old throws `COPIES_STALE`.
 *
 * 1 the link's signature is from an `active` key of `iss`, and `iss` is `joined`;
 * 2 `aud` is this server, the time is inside `iat..exp` (a life of at most 300 seconds, 60 seconds of skew on `iat` only), and the
 *   `jti` was not seen before;
 * 3 the receipt verifies under a registry key `current` or `verify_only`, and is a user's;
 * 4 the chain has 1 to 8 hops, the first hop's issuer is the receipt's holder, each `aud` is the next `iss`, the last hop is the
 *   link's own;
 * 5 every hop names the receipt's `sub` and its hash, and is signed by a key of its issuer that is not `revoked`;
 * 6 no server in the chain is `revoked` or unknown now (a `suspended` one may be in it);
 * 7 the id is not in the answer of the prefix query made for this link;
 * 8 `bind` is one entry `{ m, d, team? }`, of a kind this server accepts (`ctx.accepts`; `apple` only for its one developer team).
 */
import { RegistryClientError } from './errors.js';
import { receiptHash, verifyReceipt, type ReceiptClaims } from './receipt.js';
import { bindClaimSchema, hopClaimsSchema, linkClaimsSchema, type BindClaim } from './schemas.js';
import { TYP } from './typ.js';
import type { Directory } from './directory.js';
import { COMPACT, isCanonicalSignature64, MAX_HOP_TOKEN, MAX_LINK_TOKEN, publicEd25519, readHeader, readPayload, verifySignature } from './tokens.js';
import { LINK_LIFETIME_SECONDS, MAX_HOPS } from './link.js';

/** A directory copy older than this is refused (`COPIES_STALE`), and so is one dated more than this ahead of `now`. */
export const COPY_MAX_AGE_SECONDS = 60;
/** The skew a link's `iat` may be ahead of this server's clock: the same as a signed request's. It does not lengthen a link's life. */
export const IAT_SKEW_SECONDS = 60;

export interface VerifyLinkContext {
  /** This server's id. */
  self: string;
  /** The registry's address as it names itself (`REGISTRY_PUBLIC_URL`): the receipt's `iss` must equal it. */
  registry: string;
  /** The directory fetched for this link. */
  directory: Directory;
  directoryFetchedAt: Date;
  now: Date;
  /**
   * True if this `jti` was not seen before. Key the store by `(iss, jti)` rather than `jti` alone, and cap what one issuer may hold: every
   * link that passes checks 1 and 2 stores a `jti` until `exp`, and a joined server could otherwise fill the store or burn another's `jti`.
   * It records the `jti` until `exp`. Called once, in check 2, after every other part of checks 1
   * and 2 passed. An error it throws passes through unchanged, as `fetchBlocked`'s does; whether the `jti` was recorded is then the
   * store's to say, and the caller treats the link as used up. **It records the link as used before checks 3 to 7 run:** a link refused later, and a link whose prefix query
   * failed, is used up, and the person needs a new link.
   */
  claimJti(jti: string, exp: number): Promise<boolean>;
  /**
   * The caller's prefix query for `id`: the ids of the answer. Called once, only after checks 1 to 6 passed, so a forged link makes
   * a server send nothing to the registry. An error it throws passes through unchanged (the caller turns it into
   * `REGISTRY_UNAVAILABLE`); the link is then used up (see `claimJti`). It must answer an array: anything else is refused (check 7). A validly signed link from a joined server
   * holding a receipt passes checks 1 to 6 and so sends one query per fresh `jti`: the caller limits `fetchBlocked` per issuer, and wraps the
   * errors of both functions before it logs them (U5: a fetch error may carry the request URL, hence the id prefix).
   */
  fetchBlocked(id: string): Promise<readonly string[]>;
  /**
   * The sign-in kinds this server can take as proof (check 8): Google, GitHub and email each on or off, and Apple only within one
   * developer team (a link whose `apple` entry names another team, or any team when `appleTeam` is absent, is refused). Check 8 comes
   * after the prefix query (check 7), as the order is: a link whose `bind` is refused has already used its `jti` and cost one query.
   */
  accepts: { google: boolean; github: boolean; email: boolean; appleTeam?: string };
}

export interface VerifiedLink {
  /** The one proof the link carries, as check 8 read it: the receiving server recomputes `d` from what the person gives and compares. */
  bind: BindClaim;
  jti: string;
  exp: number;
  issuer: string;
  receipt: string;
  claims: ReceiptClaims;
  hops: string[];
}

const fail = (check: number): RegistryClientError => new RegistryClientError('LINK_INVALID', { check });

type Servers = Directory['servers'];
const one = <T>(rows: readonly T[]): T | undefined => (rows.length === 1 ? rows[0] : undefined);

/** Checks 4, 5 and 6 of a chain, with a directory fetched for this link. `lastIssuer` and `lastAudience` are the link's own. */
export async function verifyChain(input: {
  receipt: string;
  claims: ReceiptClaims;
  hops: readonly string[];
  directory: Directory;
  lastIssuer: string;
  lastAudience: string;
}): Promise<void> {
  const { claims, hops, directory } = input;

  // Check 4: the shape of the chain. A hop that is not a hop (its token form, its header, its claims) cannot take its place in it.
  // A chain may name one server twice (a > b > a > c): nothing in the plan forbids it, and each hop is signed and checked. A test pins it.
  if (hops.length < 1 || hops.length > MAX_HOPS) throw fail(4);
  const parsed = hops.map((token) => {
    try {
      if (typeof token !== 'string' || token.length > MAX_HOP_TOKEN || !COMPACT.test(token)) throw new Error('shape');
      if (!isCanonicalSignature64(token.split('.')[2]!)) throw new Error('signature');
      const kid = readHeader(token, TYP.hop, 'EdDSA');
      return { token, kid, claims: hopClaimsSchema.parse(readPayload(token)) };
    } catch {
      throw fail(4);
    }
  });
  if (parsed[0]!.claims.iss !== claims.holder.server) throw fail(4);
  for (let i = 0; i + 1 < parsed.length; i++) if (parsed[i]!.claims.aud !== parsed[i + 1]!.claims.iss) throw fail(4);
  const last = parsed[parsed.length - 1]!.claims;
  if (last.iss !== input.lastIssuer || last.aud !== input.lastAudience) throw fail(4);

  // Check 5: each hop names this person and this receipt, and its signature is from a key of its issuer that is not revoked
  // (a retired key is fine for an old hop). The key is looked up under the hop's own issuer, so another server's key fails.
  // A hop whose issuer is not in the directory is left to check 6, which refuses it.
  if (claims.sub === undefined) throw fail(5);
  let rcpt: string;
  try {
    rcpt = receiptHash(input.receipt);
  } catch {
    throw fail(5);
  }
  const servers: Servers = directory.servers;
  for (const hop of parsed) {
    if (hop.claims.sub !== claims.sub || hop.claims.rcpt !== rcpt) throw fail(5);
    const server = one(servers.filter((s) => s.id === hop.claims.iss));
    if (server === undefined) continue;
    try {
      const key = one(server.keys.filter((k) => k.kid === hop.kid));
      const jwk = key && key.state !== 'revoked' ? publicEd25519(key.publicJwk) : null;
      if (!jwk) throw new Error('key');
      await verifySignature(hop.token, jwk, hop.kid, 'EdDSA');
    } catch {
      throw fail(5);
    }
  }

  // Check 6: no server of the chain is revoked or unknown now. A suspended one may be in it.
  for (const hop of parsed) {
    const server = one(servers.filter((s) => s.id === hop.claims.iss));
    if (server === undefined || server.state === 'revoked') throw fail(6);
  }
}

/**
 * Checks a link, in the order of the list at the top of this file. One function, one step after another: do not move a step.
 * Check 7 and the `jti` record are the two calls out of the package; both are the caller's.
 */
export async function verifyLink(token: string, ctx: VerifyLinkContext): Promise<VerifiedLink> {
  const nowMs = ctx.now.getTime();
  const copyAge = nowMs - ctx.directoryFetchedAt.getTime();
  if (!(Math.abs(copyAge) <= COPY_MAX_AGE_SECONDS * 1000)) throw new RegistryClientError('COPIES_STALE');
  const nowSec = Math.floor(nowMs / 1000);

  // Check 1: the signature is from an active key of `iss`, and `iss` is joined.
  let link: ReturnType<typeof linkClaimsSchema.parse>;
  try {
    if (typeof token !== 'string' || token.length > MAX_LINK_TOKEN || !COMPACT.test(token)) throw new Error('shape');
    if (!isCanonicalSignature64(token.split('.')[2]!)) throw new Error('signature');
    const kid = readHeader(token, TYP.link, 'EdDSA');
    link = linkClaimsSchema.parse(readPayload(token));
    const issuer = one(ctx.directory.servers.filter((s) => s.id === link.iss));
    if (!issuer || issuer.state !== 'joined') throw new Error('issuer');
    const key = one(issuer.keys.filter((k) => k.kid === kid));
    const jwk = key && key.state === 'active' ? publicEd25519(key.publicJwk) : null;
    if (!jwk) throw new Error('key');
    await verifySignature(token, jwk, kid, 'EdDSA');
  } catch {
    throw fail(1);
  }

  // Check 2: for this server, in its time, and once. `claimJti` comes last.
  if (link.aud !== ctx.self) throw fail(2);
  if (link.exp - link.iat <= 0 || link.exp - link.iat > LINK_LIFETIME_SECONDS) throw fail(2);
  if (link.iat > nowSec + IAT_SKEW_SECONDS || nowSec >= link.exp) throw fail(2);
  if (!(await ctx.claimJti(link.jti, link.exp))) throw fail(2);

  // Check 3: the receipt is the registry's, and a user's.
  let claims: ReceiptClaims;
  try {
    claims = await verifyReceipt(link.receipt, ctx.directory.registryKeys, { issuer: ctx.registry });
  } catch {
    throw fail(3);
  }
  if (claims.kind !== 'user' || claims.sub === undefined) throw fail(3);

  // Checks 4 to 6: the chain.
  await verifyChain({ receipt: link.receipt, claims, hops: link.hops, directory: ctx.directory, lastIssuer: link.iss, lastAudience: link.aud });

  // Check 7: the prefix query, made for this link only now.
  const blocked = await ctx.fetchBlocked(claims.sub);
  if (!Array.isArray(blocked) || blocked.includes(claims.sub)) throw fail(7);

  // Check 8: `bind` is one entry, of a kind this server accepts. Its digest is the receiving server's to compare with the proof it is given.
  const bind = bindClaimSchema.safeParse(link.bind);
  if (!bind.success) throw fail(8);
  const accepted = bind.data.m === 'apple' ? ctx.accepts.appleTeam !== undefined && bind.data.team === ctx.accepts.appleTeam : ctx.accepts[bind.data.m] === true;
  if (!accepted) throw fail(8);

  return { bind: bind.data, jti: link.jti, exp: link.exp, issuer: link.iss, receipt: link.receipt, claims, hops: link.hops };
}
