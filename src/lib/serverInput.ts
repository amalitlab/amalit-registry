/** Shared checks of the server operations (R3a): the production URL rule, and the reason for a failed conditional update. */
import type { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';

/**
 * A server's address, checked and written in ONE spelling, so two spellings of one address are one address. Each spelling is either
 * FOLDED to one form or REFUSED (`url-invalid`); nothing is left for the parser to reinterpret silently (amalit-registry#37, #41).
 *
 * FOLDED: the scheme and the host go to lower case; a default port is dropped; for a `base_url` (a base, not a route) trailing
 * slashes are dropped; a `push_url` with no path gets the one `/` its request would carry anyway. The result is built from the
 * parts, never from `href`. The path is otherwise as typed.
 *
 * REFUSED, in both addresses: not an absolute http(s) URL (https only with NODE_ENV=production); credentials; a query or a fragment,
 * a bare `?` or `#` included (the parser reports both as empty, so the raw text is checked); a host that is not one; a backslash, a
 * space or a control character anywhere (the parser turns a backslash into a slash and deletes a tab or newline or trims a space,
 * so the typed text and the stored one would differ); anything but exactly `//` and a host after the scheme (`https:///x` is host
 * `x` to the parser, so changes would be pushed to a server nobody named); a dot or dot-dot path segment, escaped or not (the parser
 * resolves it); a host with a trailing dot (`d.example.test.` is the same host, so a second address).
 * REFUSED in a `base_url` only: a percent-escape in the path (`%2f`, `%7e`, `%7E` are spellings of one path; the registry does not
 * decode them to fold them). A `push_url` keeps its escapes as typed: it is a route, and it is not unique.
 */
function normaliseUrl(value: string, isBase: boolean): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OperatorError('url-invalid');
  }
  const ok = process.env.NODE_ENV === 'production' ? url.protocol === 'https:' : url.protocol === 'https:' || url.protocol === 'http:';
  if (!ok || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '' || /[?#]/.test(value)) {
    throw new OperatorError('url-invalid');
  }
  if (/[\\\u0000-\u0020\u007f-\u009f]/.test(value) || !/^https?:\/\/[^/]/i.test(value) || url.hostname.endsWith('.')) {
    throw new OperatorError('url-invalid');
  }
  const rawPath = value.slice(value.indexOf('//') + 2).replace(/^[^/]*/, '');
  if (rawPath.split('/').some((seg) => /^(\.|%2e){1,2}$/i.test(seg)) || (isBase && rawPath.includes('%'))) {
    throw new OperatorError('url-invalid');
  }
  const path = isBase ? url.pathname.replace(/\/+$/, '') : url.pathname;
  return `${url.protocol}//${url.host}${path}`;
}

/** `base_url`: the address of the server's public API, with no trailing slash (it is a base, not a route). */
export function normaliseBaseUrl(value: string): string {
  return normaliseUrl(value, true);
}

/** `push_url`: a full route (`POST <push_url>`), so its trailing slash is kept: `/push/` and `/push` can be two routes. */
export function normalisePushUrl(value: string): string {
  return normaliseUrl(value, false);
}

/** A server's state, or `server-unknown`. Read only to choose the reason after a conditional update changed no row. */
export async function stateOfServer(tx: Prisma.TransactionClient, id: string): Promise<string> {
  const row = await tx.server.findUnique({ where: { id }, select: { state: true } });
  if (!row) throw new OperatorError('server-unknown');
  return row.state;
}
