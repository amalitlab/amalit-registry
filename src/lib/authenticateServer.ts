/**
 * `authenticateServer` (plan A6, amalit-registry#7): which joined server signed this request, with which key. The
 * steps run in this order, and each refusal throws its code (U5: the code only, never which part was wrong):
 *
 * 1. no header, or another scheme than `Amalit-Server`: `UNAUTHENTICATED`;
 * 2. not a compact JWS, a `typ` other than `amalit-request+jwt`, an `alg` other than `EdDSA`, no `kid`, or a `kid` in no
 *    `server_keys` row: `REQUEST_SIGNATURE_INVALID`;
 * 3. a signature that does not verify with that key (EdDSA only): `REQUEST_SIGNATURE_INVALID`;
 * 4. an `iss` that is not the key's server, an `aud` that is not `REGISTRY_PUBLIC_URL`, an `htm` that is not the
 *    method, an `htu` that is not `req.originalUrl`, a `bh` that is not the SHA-256 of the raw body:
 *    `REQUEST_SIGNATURE_INVALID`;
 * 5. `exp - iat > 60`, an `iat` more than 60 seconds ahead of the database's clock or an `exp` more than 60 seconds
 *    behind it: `REQUEST_EXPIRED`;
 * 6. a `pending`, `suspended` or `revoked` server: `SERVER_NOT_JOINED`, `SERVER_SUSPENDED`, `SERVER_REVOKED`;
 * 7. a key that is not `active`: `KEY_NOT_ACTIVE`;
 * 8. a `jti` seen before: `REQUEST_REPLAYED`.
 *
 * The server's state comes before the key's, so a revoked server (whose keys are all revoked) answers `SERVER_REVOKED`.
 * Step 8 runs only after every other step passed, so a caller without a valid signature cannot fill `request_ids`.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import { z } from 'zod';
import type { Config } from '../config.js';
import { Prisma, type PrismaClient } from '../generated/prisma/index.js';
import { dbClock, type Clock } from './dbClock.js';
import { RegistryError } from './errors.js';

/** The request's `typ`, and its only algorithm (A6). */
export const REQUEST_TYP = 'amalit-request+jwt';
/** The longest lifetime a token may claim, and the tolerance either side of the database's clock, in seconds. */
export const REQUEST_WINDOW_SECONDS = 60;
/**
 * How long a spent `jti` is kept after its `exp`. A token passes step 5 until 60 seconds after its `exp`, by a clock up
 * to a second old, and a request can be slow between step 5 and step 8: the row stays a further 60 seconds, so the
 * sweep never deletes the row of a token that can still pass (amalit-registry#7, condition 1).
 */
export const REQUEST_ID_KEPT_SECONDS = 120;

export interface SignedRequest {
  /** The `Authorization` header as received. */
  header?: string;
  method: string;
  originalUrl: string;
  /** The body's bytes as read (after any `Content-Encoding` was undone); zero bytes for a request without a body. */
  rawBody: Buffer;
}

export interface AuthenticatedServer {
  serverId: string;
  kid: string;
  canSuspend: boolean;
  /** The operator's one server for `hadronmemory.com` and `amalit.ai` (amalit-registry#152). */
  canClaimPlatformRoots: boolean;
  claimLimitPerDay: number;
}

const SCHEME = /^Amalit-Server +([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+) *$/;
/** A key id: base64url, as the server keys' RFC 7638 thumbprints are, with room to spare. */
const KID = /^[A-Za-z0-9_-]{1,128}$/;
/** No signed request needs more: a longer header is refused before it is decoded. */
const MAX_TOKEN = 4096;

const claims = z.object({
  v: z.literal(1),
  iss: z.string(),
  aud: z.string(),
  htm: z.string(),
  htu: z.string(),
  bh: z.string(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().nonnegative(),
  // 16 bytes in base64url, unpadded.
  jti: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
});

const clocks = new WeakMap<PrismaClient, Clock>();
/** The default clock of `db`: one per client, so one per host. */
function clockOf(db: PrismaClient): Clock {
  let clock = clocks.get(db);
  if (!clock) clocks.set(db, (clock = dbClock(db)));
  return clock;
}

function invalid(): never {
  throw new RegistryError('REQUEST_SIGNATURE_INVALID');
}

/** Equal strings, compared in constant time. */
function same(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function authenticateServer(
  db: PrismaClient,
  config: Pick<Config, 'publicUrl'>,
  req: SignedRequest,
  clock: Clock = clockOf(db),
): Promise<AuthenticatedServer> {
  // 1. The scheme.
  const header = req.header;
  if (typeof header !== 'string' || !/^Amalit-Server /.test(header)) throw new RegistryError('UNAUTHENTICATED');
  const match = SCHEME.exec(header);
  if (!match || match[1]!.length > MAX_TOKEN) invalid();
  const token = match[1]!;

  // 2. The header, and the key it names.
  let protectedHeader: ReturnType<typeof decodeProtectedHeader>;
  try {
    protectedHeader = decodeProtectedHeader(token);
  } catch {
    invalid();
  }
  const { typ, alg, kid } = protectedHeader;
  // The kid's shape is judged before it reaches the database, which refuses some characters (a NUL) with an error
  // that would answer INTERNAL and go uncounted (PR #55, LOCAL F2).
  if (typ !== REQUEST_TYP || alg !== 'EdDSA' || typeof kid !== 'string' || !KID.test(kid)) invalid();
  const key = await db.serverKey.findUnique({
    where: { kid },
    select: { kid: true, publicJwk: true, state: true, server: { select: { id: true, state: true, canSuspend: true, canClaimPlatformRoots: true, claimLimitPerDay: true } } },
  });
  if (!key) invalid();

  // 3. The signature, EdDSA only.
  let payload: Uint8Array;
  try {
    const jwk = key.publicJwk as { kty?: unknown; crv?: unknown; x?: unknown };
    if (jwk?.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') invalid();
    const publicKey = await importJWK({ kty: 'OKP', crv: 'Ed25519', x: jwk.x }, 'EdDSA');
    ({ payload } = await compactVerify(token, publicKey, { algorithms: ['EdDSA'] }));
  } catch {
    invalid();
  }

  // 4. What was signed is this request, from this key's server, to this registry.
  let parsed: z.infer<typeof claims>;
  try {
    parsed = claims.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)));
  } catch {
    invalid();
  }
  const bh = createHash('sha256').update(req.rawBody).digest('base64url');
  if (
    !same(parsed.iss, key.server.id) ||
    !same(parsed.aud, config.publicUrl) ||
    !same(parsed.htm, req.method.toUpperCase()) ||
    !same(parsed.htu, req.originalUrl) ||
    !same(parsed.bh, bh)
  ) {
    invalid();
  }

  // 5. The window, by the database's clock.
  const now = await clock();
  if (
    parsed.exp - parsed.iat > REQUEST_WINDOW_SECONDS ||
    parsed.iat > now + REQUEST_WINDOW_SECONDS ||
    parsed.exp < now - REQUEST_WINDOW_SECONDS
  ) {
    throw new RegistryError('REQUEST_EXPIRED');
  }

  // 6. The server, then 7. the key.
  if (key.server.state === 'pending') throw new RegistryError('SERVER_NOT_JOINED');
  if (key.server.state === 'suspended') throw new RegistryError('SERVER_SUSPENDED');
  if (key.server.state === 'revoked') throw new RegistryError('SERVER_REVOKED');
  if (key.server.state !== 'joined') invalid();
  if (key.state !== 'active') throw new RegistryError('KEY_NOT_ACTIVE');

  // 8. The id, once: a statement of its own, in no other transaction. The row holds no name and no server (U4).
  try {
    await db.$executeRaw`
      INSERT INTO request_ids (jti, expires_at)
      VALUES (${parsed.jti}, to_timestamp(${parsed.exp}::bigint) + make_interval(secs => ${REQUEST_ID_KEPT_SECONDS}))`;
  } catch (err) {
    if (isUniqueViolation(err)) throw new RegistryError('REQUEST_REPLAYED');
    throw err;
  }

  return { serverId: key.server.id, kid: key.kid, canSuspend: key.server.canSuspend, canClaimPlatformRoots: key.server.canClaimPlatformRoots, claimLimitPerDay: key.server.claimLimitPerDay };
}

/** A raw statement that met a unique index: Prisma's P2010 with PostgreSQL's 23505. */
function isUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === 'P2002') return true;
  const meta = err.meta as { code?: unknown } | undefined;
  return err.code === 'P2010' && meta?.code === '23505';
}
