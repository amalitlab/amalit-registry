/**
 * `GET /v1/directory` (R7): behind `requireServer`. What a joined server learns about the other servers, their keys and the
 * registry's keys, each with its state. Never cached by a shared cache (`private, no-cache`); a strong ETag, 304 on a match.
 * It takes no name, no id and no prefix in its path or query string (B2). The request line names the calling server.
 */
import { Router } from 'express';
import type { SignedRoutes } from '../app.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { readDirectory } from '../lib/readDirectory.js';
import { sendWithEtag } from './etag.js';
import { asyncRoute } from './respond.js';

export function directoryRoutes(deps: { db: PrismaClient }, signed: SignedRoutes): Router {
  const router = Router();
  router.get('/v1/directory', signed.requireServer(), asyncRoute(async (_req, res) => {
    res.set('Cache-Control', 'private, no-cache');
    sendWithEtag(res, await readDirectory(deps.db));
  }));
  return router;
}
