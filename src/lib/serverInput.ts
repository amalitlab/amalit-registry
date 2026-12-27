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
 * control character anywhere (the parser turns `\` into `/` and strips tabs and newlines); any `@` in the authority, so
 * credentials and an empty user part too (`https://@a.test/p` and `https://:@a.test/p` would be stored as `https://a.test/p`;
 * #63); a port with a leading zero (`:0443` would be dropped as the default, `:08443` stored as `:8443`; #63); an IPv6 literal
 * not already in the parser's form, ignoring case (`[0:0:0:0:0:0:0:1]` would be stored as `[::1]`, `[2001:0db8::1]` as
 * `[2001:db8::1]`, `[::ffff:127.0.0.1]` as `[::ffff:7f00:1]`; #63); a query or a fragment,
 * a bare `?` or `#` included (the parser reports both as empty, so the raw text is checked); a dot segment (`.` or `..`, also
 * written `%2e`: the parser resolves it, so another path would be stored than the one typed); a host that ends in a dot
 * (`dot.example.test.`); a host that is not one; a host with a non-ASCII character (`é.test` would be stored as `xn--9ca.test`
 * and the full-width dot of `a。test` as a plain one: the stored host must be the one typed), with a percent-escape
 * (`ex%61mple.test` would be decoded), or an IPv4 address in a form other than four decimal numbers (`127.1`, `0x7f.1` and
 * `127.0.0.1.` would be rewritten to `127.0.0.1`).
 * REFUSED in `base_url` only: any percent-escape (`%2F` and `%2f` are one address in two spellings; a base has no use for one)
 * and any non-ASCII character, in the path too (the parser would store `é` as `%C3%A9`, which this function then refuses).
 * A `push_url` is a route and is not unique, so its escapes are kept as typed, and raw non-ASCII in its path is escaped by the
 * parser (`é` becomes `%C3%A9` while a typed `%c3%a9` stays lower-case): two spellings of one route can be stored, which does
 * no harm.
 * NOT FOLDED, out of scope: an empty path segment is kept (`//a` and `/a` stay two spellings of one `base_url`).
 * FOLDED: the scheme and the host to lower case (an IPv6 literal's hex digits too), a default port dropped (and an empty one), the trailing slash of a `base_url`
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
  // The authority as typed, judged raw because the parser rewrites what it is given. No `@` at all: the parser drops an empty
  // user part without a trace (#63). Then the host (an IPv6 literal with its brackets) and the port, if a colon follows.
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1] ?? '';
  const parts = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(authority);
  const typedHost = parts?.[1] ?? '';
  const typedPort = parts?.[2];
  if (
    authority.includes('@') ||
    (typedPort !== undefined && /^0\d/.test(typedPort)) ||
    (typedHost.startsWith('[') && typedHost.toLowerCase() !== url.hostname)
  ) {
    throw new OperatorError('url-invalid');
  }
  if (
    /[^\u0000-\u007f]/.test(typedHost) ||
    typedHost.includes('%') ||
    (/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) && typedHost.toLowerCase() !== url.hostname) ||
    (!keepTrailingSlash && /[^\u0000-\u007f]/.test(value))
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
