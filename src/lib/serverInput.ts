/** Shared checks of the server operations (R3a): the production URL rule, and the reason for a failed conditional update. */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';

/** With NODE_ENV=production a URL must be https; otherwise any absolute http(s) URL is accepted. Throws `url-invalid`. */
export function checkUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OperatorError('url-invalid');
  }
  const ok = process.env.NODE_ENV === 'production' ? url.protocol === 'https:' : url.protocol === 'https:' || url.protocol === 'http:';
  if (!ok) throw new OperatorError('url-invalid');
}

/** A server's state, or `server-unknown`. Read only to choose the reason after a conditional update changed no row. */
export async function stateOfServer(tx: Prisma.TransactionClient, id: string): Promise<string> {
  const row = await tx.server.findUnique({ where: { id }, select: { state: true } });
  if (!row) throw new OperatorError('server-unknown');
  return row.state;
}
