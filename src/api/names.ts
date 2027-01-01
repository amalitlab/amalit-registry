/**
 * The name routes (R5a), all behind `requireServer` and mounted at the root by their FULL path, never on a router mounted at
 * `/v1/names`: the request line names no calling server under that path (src/api/requestLog.ts), and a target such as
 * `//v1/names/x` must match no route at all.
 *
 *  - `POST /v1/names/check`   `{ names: [1..100] }`        → 200 `{ results }`, in the order asked.
 *  - `POST /v1/names/reserve` `{ name }`                   → 200 `{ reservation, expiresAt }`; `NAME_INVALID`, `NAME_TAKEN`, `CLAIM_LIMIT_REACHED`.
 *  - `POST /v1/names/release` `{ reservation }`            → 204, also for a token that matches no row.
 *  - `POST /v1/names/confirm` `{ reservation, kind, previousReceipt? }` → 200 `{ id?, commitBy }`: the name is `pending`, the server learns the identity id
 *                                                            (a `user` claim only); NO receipt. `RESERVATION_NOT_FOUND`; a repeat with the other kind is `BAD_REQUEST`.
 *                                                            With `previousReceipt` (R6, a rename by the holder) the id is the old one and the other refusals
 *                                                            are `RECEIPT_INVALID`, `REISSUE_OPEN`, `RECEIPT_STALE`, `NOT_HOLDER`, and `BAD_REQUEST` (another kind or the same name).
 *  - `POST /v1/names/commit`  `{ reservation }`            → 200 `{ receipt }`: the name is `active`, and a rename's old name `retired` with it.
 *                                                            `RESERVATION_NOT_FOUND`; `RECEIPT_STALE` when the old name was retired first (the new name is freed).
 *
 * The daily claim limit counts at RESERVE (plan revision 10): a reservation counts when it is made, so holding many and confirming later cannot
 * pass it. A reservation that is released or lapses stays counted for the day: the registry keeps no server beside a reservation (U13), so
 * it cannot give the count back.
 *
 * B2: no route takes a name, an id or a prefix in its path or its query string; names travel in POST bodies. U4: no log line holds a
 * name, a token or a hash of either. U5: an error carries a code, never a value. A body of another shape is `BAD_REQUEST`.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { assertClaimAllowed, type ClaimCounter } from '../lib/claimCounter.js';
import { checkNames } from '../lib/checkNames.js';
import { commitName } from '../lib/commitName.js';
import { confirmName } from '../lib/confirmName.js';
import { RegistryError } from '../lib/errors.js';
import type { IdentityPool } from '../lib/identityPool.js';
import { releaseReservation, RESERVATION_TOKEN } from '../lib/releaseReservation.js';
import { reserveName } from '../lib/reserveName.js';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import type { RateLimits } from '../lib/rateLimits.js';
import type { DigestSigner } from '../lib/signer.js';
import type { RequireServer } from './signed.js';
import { asyncRoute } from './respond.js';

const checkBody = z.object({ names: z.array(z.string()).min(1).max(100) }).strict();
const reserveBody = z.object({ name: z.string() }).strict();
const releaseBody = z.object({ reservation: z.string().regex(RESERVATION_TOKEN) }).strict();
// previousReceipt (R6): a compact receipt is under 4096 characters; an empty one is a body of another shape, never a plain claim.
const confirmBody = z
  .object({ reservation: z.string().regex(RESERVATION_TOKEN), kind: z.enum(['user', 'org']), previousReceipt: z.string().min(1).max(4096).optional() })
  .strict();
const commitBody = releaseBody;

/** The parsed body, or `BAD_REQUEST`: the issue's zod failure carries no value out, only this code. */
function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new RegistryError('BAD_REQUEST');
  return result.data;
}

export function nameRoutes(deps: {
  config: Config;
  db: PrismaClient;
  limits: RateLimits;
  claimCounter: ClaimCounter;
  /** The registry's receipt signer (a promise in tests, where it is made once). */
  signer: DigestSigner | Promise<DigestSigner>;
  /** This host's pool of identity ids (R5b). */
  identityPool: Pick<IdentityPool, 'take'>;
  requireServer: RequireServer;
}): Router {
  const router = Router();

  router.post('/v1/names/check', deps.requireServer(deps.limits.check), asyncRoute(async (req, res) => {
    const { names } = parse(checkBody, req.body);
    res.json({ results: await checkNames(deps.db, names) });
  }));

  router.post('/v1/names/reserve', deps.requireServer(deps.limits.reserve), asyncRoute(async (req, res) => {
    const { name } = parse(reserveBody, req.body);
    // The day's claim limit first (R4): a server over it is told so before any name is looked at.
    const server = res.locals.server as AuthenticatedServer;
    assertClaimAllowed(deps.claimCounter, server);
    // The slot is taken in the same step as the check, before any await: a burst cannot all pass the check and overshoot the limit.
    const slot = deps.claimCounter.hold(server.serverId);
    let made: Awaited<ReturnType<typeof reserveName>>;
    try {
      made = await reserveName(deps.db, name, deps.config.reservationTtlSeconds, server.canClaimPlatformRoots);
    } catch (err) {
      // A refused reserve (name taken, invalid, reserved) is not a claim. An error after the row committed (a dropped reply) is not counted
      // either (decided with the gate of #91): that reservation lapses when its reservation TTL ends (up to an hour), the name answers as taken
      // until then, and a later reserve takes the expired row over. The count is neither added nor given back for it.
      slot.release();
      throw err;
    }
    // The reservation counts against the day's limit now, not at the confirm: a server cannot hold many and confirm them later.
    slot.count();
    const { reservation, expiresAt } = made;
    // The token is a secret that is shown once: nothing may keep a copy of this answer.
    res.set('Cache-Control', 'no-store').json({ reservation, expiresAt: expiresAt.toISOString() });
  }));

  router.post('/v1/names/release', deps.requireServer(), asyncRoute(async (req, res) => {
    const { reservation } = parse(releaseBody, req.body);
    await releaseReservation(deps.db, reservation);
    res.status(204).end();
  }));

  router.post('/v1/names/confirm', deps.requireServer(), asyncRoute(async (req, res) => {
    const { reservation, kind, previousReceipt } = parse(confirmBody, req.body);
    const server = res.locals.server as AuthenticatedServer;
    const answer = await confirmName(
      { db: deps.db, signer: await deps.signer, issuer: deps.config.publicUrl, pool: deps.identityPool, commitWindowSeconds: deps.config.commitWindowSeconds },
      { reservation, kind, caller: { serverId: server.serverId, kid: server.kid }, ...(previousReceipt === undefined ? {} : { previousReceipt }) },
    );
    // The answer names an identity id: nothing may keep a copy of it.
    res.set('Cache-Control', 'no-store').json({ ...(answer.id === undefined ? {} : { id: answer.id }), commitBy: answer.commitBy.toISOString() });
  }));

  router.post('/v1/names/commit', deps.requireServer(), asyncRoute(async (req, res) => {
    const { reservation } = parse(commitBody, req.body);
    const { receipt } = await commitName({ db: deps.db, commitWindowSeconds: deps.config.commitWindowSeconds }, { reservation });
    res.set('Cache-Control', 'no-store').json({ receipt });
  }));

  return router;
}
