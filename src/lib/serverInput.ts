/** Shared checks of the server operations (R3a): the production URL rule, and the reason for a failed conditional update. */
import type { Prisma } from '../generated/prisma/index.js';
import { isDevelopmentEnvironment } from './devEnvironment.js';
import { OperatorError } from './operatorError.js';

/**
 * A server's address, checked and written in ONE spelling, so two spellings of one address are one address. Each spelling the
 * parser would otherwise read for itself is either FOLDED to one form or REFUSED (`url-invalid`); nothing is silently
 * reinterpreted. (amalit-registry#37, #41; cor:urn:010:06 says nothing of a spelling, so folding and refusing both fit.)
 *
 * REFUSED, in both addresses: not an absolute `http(s)://<host>` URL (http only with NODE_ENV development or test, see `isDevelopmentEnvironment`; anything else is https only); an empty authority
 * (`https:///x` would be read as host `x`: changes would be pushed to a server nobody named); a backslash, white space or a
 * control character anywhere (the parser turns `\` into `/` and strips tabs and newlines); credentials; a query or a fragment,
 * a bare `?` or `#` included (the parser reports both as empty, so the raw text is checked); a dot segment (`.` or `..`, also
 * written `%2e`: the parser resolves it, so another path would be stored than the one typed); a host that ends in a dot
 * (`dot.example.test.`); a host that is not one.
 * REFUSED in `base_url` only: any percent-escape (`%2F` and `%2f` are one address in two spellings; a base has no use for one).
 * A `push_url` is a route and is not unique, so its escapes are kept as typed.
 * FOLDED: the scheme and the host to lower case, a default port dropped (and an empty one), the trailing slash of a `base_url`
 * dropped (a `push_url` keeps it: `/push/` and `/push` can be two routes), a `push_url` with no path given `/` (the same request).
 *
 * The result is built from the parts, never from `href`.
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
  const hasHost = /^[a-z][a-z0-9+.-]*:\/\/[^/\\?#]/i.test(value);
  const rawPath = value.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  if (
    !hasHost ||
    /[\u0000-\u0020\u007f\\]/.test(value) ||
    url.hostname.endsWith('.') ||
    (!keepTrailingSlash && value.includes('%')) ||
    /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(rawPath)
  ) {
    throw new OperatorError('url-invalid');
  }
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
