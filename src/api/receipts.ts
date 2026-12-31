/**
 * The receipt routes (R14a, amalit-registry#21), behind `requireServer` and mounted by their FULL path like the name routes: the request
 * line names no calling server under `/v1/receipts/` (src/api/requestLog.ts), so its lines hold no server.
 *
 *  - `POST /v1/receipts/reissue` `{ held?, gone?, orphaned?, done? }` → 200 `{ held?, done }`. Each list is up to 100 (more is `BAD_REQUEST`).
 *    `REISSUE_CLOSED` outside a run. A `held` receipt is answered `{ status: 'noted' }` or `{ status: 'refused', code }` with `code` one of
 *    `RECEIPT_INVALID`, `NOT_HOLDER`, `RECEIPT_STALE`. `REISSUE_NOTE_LIMIT` when the server's `gone` and `orphaned` notes pass the cap. A body with
 *    a key it does not list (`linked`, which a server sends only after the judging, R14b) is `BAD_REQUEST`. It issues nothing.
 *
 *  - `POST /v1/receipts/rehome` `{ receipt, hops: string[1..8], storedAt }` (R15, amalit-registry#23) → 200 `{ status: 'noted' | 'review' | 'refused' }` or
 *    `{ status: 'issued', receipt }`. `REHOME_CLOSED` outside a run; `RECEIPT_INVALID`; `RECEIPT_STALE`. See `src/lib/presentForRehome.ts`.
 *
 * U4, U5: no name, id, digest or receipt in a log line or an error; the answer carries nothing of a receipt it noted.
 */
import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import type { AuthenticatedServer } from '../lib/authenticateServer.js';
import type { DigestKeyVault } from '../lib/digestKey.js';
import { RegistryError } from '../lib/errors.js';
import { presentForReissue } from '../lib/presentForReissue.js';
import { MAX_HOPS, presentForRehome } from '../lib/presentForRehome.js';
import type { DigestSigner } from '../lib/signer.js';
import { asyncRoute } from './respond.js';
import type { RequireServer } from './signed.js';

// A compact receipt is under 4096 characters; a name is at most 64. Lists past 100 are `BAD_REQUEST`, not truncated: `presentForReissue` refuses them
// (and counts the refusal per server), so the route does not cut them first.
const receipt = z.string().min(1).max(4096);
const nameText = z.string().min(1).max(256);
const reissueBody = z
  .object({
    held: z.array(receipt).optional(),
    gone: z.array(nameText).optional(),
    orphaned: z.array(nameText).optional(),
    done: z.boolean().optional(),
  })
  .strict();

const rehomeBody = z.object({ receipt, hops: z.array(z.string().min(1).max(1024)).min(1).max(MAX_HOPS), storedAt: z.string().min(1).max(64) }).strict();

export function receiptRoutes(deps: { config: Config; db: PrismaClient; vault: DigestKeyVault; signer: DigestSigner | Promise<DigestSigner>; requireServer: RequireServer }): Router {
  const router = Router();

  router.post('/v1/receipts/reissue', deps.requireServer(), asyncRoute(async (req, res) => {
    const parsed = reissueBody.safeParse(req.body);
    if (!parsed.success) throw new RegistryError('BAD_REQUEST');
    const server = res.locals.server as AuthenticatedServer;
    const { held, gone, orphaned, done } = parsed.data;
    const answer = await presentForReissue(
      { db: deps.db, vault: deps.vault, issuer: deps.config.publicUrl, maxNotesPerServer: deps.config.reissueMaxNotesPerServer },
      { caller: { serverId: server.serverId }, ...(held === undefined ? {} : { held }), ...(gone === undefined ? {} : { gone }), ...(orphaned === undefined ? {} : { orphaned }), ...(done === undefined ? {} : { done }) },
    );
    // The answer says which receipts were noted: nothing may keep a copy of it.
    res.set('Cache-Control', 'no-store').json(answer);
  }));

  router.post('/v1/receipts/rehome', deps.requireServer(), asyncRoute(async (req, res) => {
    const parsed = rehomeBody.safeParse(req.body);
    if (!parsed.success) throw new RegistryError('BAD_REQUEST');
    const server = res.locals.server as AuthenticatedServer;
    const answer = await presentForRehome(
      { db: deps.db, signer: await deps.signer, issuer: deps.config.publicUrl },
      { caller: { serverId: server.serverId, kid: server.kid }, ...parsed.data },
    );
    // The answer may carry a receipt: nothing may keep a copy of it.
    res.set('Cache-Control', 'no-store').json(answer);
  }));

  return router;
}
