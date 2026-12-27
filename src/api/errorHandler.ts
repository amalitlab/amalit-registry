/**
 * The last middleware. A {@link RegistryError} answers its status and code; a body the JSON parser refused answers
 * `BAD_REQUEST`; anything else goes to {@link reportError} and answers `INTERNAL` (503 when the database is down, else
 * 500). Nothing reaches Express's own handler, which would print the error's message to stderr.
 */
import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '../generated/prisma/index.js';
import { reportError } from '../lib/errorReport.js';
import { RegistryError } from '../lib/errors.js';
import { sendError } from './respond.js';

/** body-parser's refusals (malformed JSON, too large, an unsupported charset or encoding): a 4xx with a `type`. */
function isBodyRefusal(err: unknown): boolean {
  const e = err as { type?: unknown; status?: unknown } | null;
  return typeof e?.type === 'string' && typeof e.status === 'number' && e.status >= 400 && e.status < 500;
}

// Prisma's codes for a database it cannot reach or that went away.
const DATABASE_DOWN = new Set(['P1001', 'P1002', 'P1017']);

export function isDatabaseDown(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  return err instanceof Prisma.PrismaClientKnownRequestError && DATABASE_DOWN.has(err.code);
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof RegistryError) {
    // The daily claim limit is fixed at an hour; a rate limit sets its own `Retry-After` before it gets here.
    if (err.code === 'CLAIM_LIMIT_REACHED') res.set('Retry-After', '3600');
    return sendError(res, err.code);
  }
  if (isBodyRefusal(err)) return sendError(res, 'BAD_REQUEST', 400);
  reportError(err, res.locals.requestId as string | undefined);
  if (res.headersSent) {
    // Too late for an answer: end the connection rather than hand the error to Express. The status line has gone out,
    // so the request line keeps that status, but its code says the request failed.
    res.locals.code = 'INTERNAL';
    res.destroy();
    return;
  }
  sendError(res, 'INTERNAL', isDatabaseDown(err) ? 503 : 500);
}

export function notFound(_req: Request, res: Response): void {
  sendError(res, 'BAD_REQUEST', 404);
}
