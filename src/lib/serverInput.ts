/** Shared checks of the server operations (R3a): the production URL rule, and the reason for a failed conditional update. */
import type { Prisma } from '../generated/prisma/index.js';
import { isDevelopmentEnvironment } from './devEnvironment.js';
import { OperatorError } from './operatorError.js';

/**
 * A server's address, checked and written in ONE spelling, so two spellings of one address are one address. Throws
 * `url-invalid` for: not an absolute http(s) URL (http only with NODE_ENV development or test, see `isDevelopmentEnvironment`); credentials; a query or a fragment,
 * a bare `?` or `#` included (the parser reports both as empty, so the raw text is checked); a host that is not one. The
 * result is built from the parts, never from `href`: the host is lower-case, a default port is dropped, and the path is as
 * typed except for the trailing slash rule of `keepTrailingSlash`.
 */
function normaliseUrl(value: string, keepTrailingSlash: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OperatorError('url-invalid');
  }
  // https always; http only in development or test (the allow-list of A7: anything else counts as production).
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && isDevelopmentEnvironment(process.env.NODE_ENV));
  if (!ok || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || /[?#]/.test(value)) {
    throw new OperatorError('url-invalid');
  }
  const path = keepTrailingSlash ? url.pathname : url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/** `base_url`: the address of the server's public API, with no trailing slash (it is a base, not a route). */
export function normaliseBaseUrl(value: string): string {
  return normaliseUrl(value, false);
}

/** `push_url`: a full route (`POST <push_url>`), so its trailing slash is kept: `/push/` and `/push` can be two routes. */
export function normalisePushUrl(value: string): string {
  return normaliseUrl(value, true);
}

/** A server's state, or `server-unknown`. Read only to choose the reason after a conditional update changed no row. */
export async function stateOfServer(tx: Prisma.TransactionClient, id: string): Promise<string> {
  const row = await tx.server.findUnique({ where: { id }, select: { state: true } });
  if (!row) throw new OperatorError('server-unknown');
  return row.state;
}
