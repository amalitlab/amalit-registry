import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { httpStatusOf, type ErrorCode } from '../lib/errors.js';

/** Answers `{"error":{"code"}}` and nothing else, and records the code for the request line. */
export function sendError(res: Response, code: ErrorCode, status: number = httpStatusOf(code)): void {
  res.locals.code = code;
  res.status(status).json({ error: { code } });
}

/** Express 4 does not catch a rejected promise: every async route goes through this, which passes it to the error handler. */
export function asyncRoute(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}
