/**
 * The registry's HTTP app. Middleware in this order: the request id, the request line, the JSON body parser, the
 * routes, the 404 handler, the error handler (last, so nothing reaches Express's default handler).
 */
import express, { Router, type Express } from 'express';
import { errorHandler, notFound } from './api/errorHandler.js';
import { publicRoutes } from './api/public.js';
import { requestId, requestLog } from './api/requestLog.js';
import type { Config } from './config.js';
import type { PrismaClient } from './generated/prisma/index.js';

/**
 * @param testRoutes for tests only: routes mounted after the registry's own and before the 404 handler, so they run
 *   through the same request line and error handler.
 */
export function buildApp(deps: { config: Config; db: PrismaClient; now?: () => number }, testRoutes?: (router: Router) => void): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestId);
  app.use(requestLog);
  app.use(express.json({ limit: '256kb' }));
  // Mounted at the root, so `req.route.path` is the whole pattern (`/v1/info`).
  app.use(publicRoutes(deps));
  if (testRoutes) {
    const router = Router();
    testRoutes(router);
    app.use(router);
  }
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
