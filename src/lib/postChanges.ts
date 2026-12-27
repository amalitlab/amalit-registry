/**
 * The one outbound call of the push (R8b, amalit-registry#14): `POST <push_url>` with `{ "changes": [<token>, ...] }`. The answer is
 * a CLASS and nothing else, so no body, no address and no error text can reach a log (U4, U5):
 * `ok` (204), `status` (any other answer, a redirect included), `timeout`, `refused` (the registry would not connect) and `network`.
 *
 *  - **Where it may go (Ruth's P1).** In production (`allowPrivate: false`) the scheme must be `https:`, and the connection is made
 *    only to public unicast addresses (`pushAddress.ts`). A name is resolved on every connection and ALL its answers are checked, so a
 *    name that answers a public address now and an internal one later cannot get through; a literal address is checked before any
 *    socket exists. `allowPrivate: true` (development and tests: `PUSH_ALLOW_PRIVATE_ADDRESSES`, refused at boot in production) allows
 *    plain `http:` and any address.
 *  - **No redirect is followed:** `node:http` follows none, and a 3xx is `status`.
 *  - **The body is never read (P2).** The call returns at the headers and hangs up, so a server that streams without end holds no
 *    socket. One `AbortSignal.timeout` covers the whole call, connect included.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { isForbiddenAddress } from './pushAddress.js';

export type PushResult = 'ok' | 'status' | 'timeout' | 'refused' | 'network';

export const PUSH_TIMEOUT_MS = 10_000;

type Answer = { address: string; family: number };
export type Lookup = (hostname: string, options: object, callback: (err: Error | null, addresses: Answer[]) => void) => void;

const resolveAll: Lookup = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => callback(err, addresses as Answer[]));
};

export function postChanges(
  pushUrl: string,
  tokens: readonly string[],
  opts: { allowPrivate: boolean; timeoutMs?: number; lookup?: Lookup },
): Promise<PushResult> {
  let url: URL;
  try {
    url = new URL(pushUrl);
  } catch {
    return Promise.resolve('refused');
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(opts.allowPrivate && url.protocol === 'http:')) return Promise.resolve('refused');
  if (url.username !== '' || url.password !== '') return Promise.resolve('refused');
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (!opts.allowPrivate && isIP(host) !== 0 && isForbiddenAddress(host)) return Promise.resolve('refused');

  const body = JSON.stringify({ changes: tokens });
  const signal = AbortSignal.timeout(opts.timeoutMs ?? PUSH_TIMEOUT_MS);
  const base = opts.lookup ?? resolveAll;
  let refused = false;
  // Node asks for one address, or for all of them (`autoSelectFamily`): both are answered, and every answer is judged.
  const lookup = (hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void): void => {
    base(hostname, options, (err, addresses) => {
      if (err) return callback(err);
      if (!opts.allowPrivate && (addresses.length === 0 || addresses.some((a) => isForbiddenAddress(a.address)))) {
        refused = true;
        return callback(new Error('refused'));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };

  return new Promise<PushResult>((resolve) => {
    let settled = false;
    const finish = (result: PushResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = (secure ? https : http).request(
      {
        protocol: url.protocol,
        hostname: host,
        port: url.port === '' ? undefined : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        agent: false,
        lookup: lookup as never,
        signal,
      },
      (res) => {
        finish(res.statusCode === 204 ? 'ok' : 'status');
        res.destroy(); // never read; hang up
        request.destroy();
      },
    );
    request.on('error', () => finish(refused ? 'refused' : signal.aborted ? 'timeout' : 'network'));
    request.end(body);
  });
}
