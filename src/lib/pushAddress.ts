/**
 * The addresses a push may never go to (R8b, amalit-registry#14, Ruth's P1). A joined server gives the registry its `push_url`, and
 * nothing checks where that name leads: a server, or its DNS, could point it at the registry's own network (a cloud metadata
 * address, the database host, the KMS endpoint) and the registry would POST there every 10 seconds, for good. So the registry
 * refuses, after resolution and on every connection (`postChanges`), any address that is not a public unicast address: unspecified,
 * loopback, private, shared (CGNAT), link-local (169.254.0.0/16, the metadata range), benchmarking, multicast and reserved IPv4;
 * unspecified, loopback, unique-local, link-local, multicast, documentation and discard IPv6; and IPv6 forms that carry an IPv4
 * address (mapped `::ffff:a.b.c.d`, compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`), judged by the IPv4 address inside.
 *
 * A value that is not an address in the canonical forms Node accepts is forbidden: the check fails closed.
 */
import { isIP } from 'node:net';

function forbiddenV4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return a >= 224;
}

function words(ip: string): number[] | null {
  let host: string;
  try {
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = host.split('::') as [string, string | undefined];
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (fill < 0 || (tail === undefined && left.length !== 8)) return null;
  const all = [...left, ...Array<string>(fill).fill('0'), ...right].map((w) => parseInt(w, 16));
  return all.length === 8 && all.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? all : null;
}

export function isForbiddenAddress(value: string): boolean {
  const family = isIP(value);
  if (family === 4) {
    const [a, b, c] = value.split('.').map(Number) as [number, number, number];
    return forbiddenV4(a, b, c);
  }
  if (family !== 6) return true;
  const w = words(value);
  if (!w) return true;
  const [w0, w1, w2, w3, w4, w5, w6, w7] = w as [number, number, number, number, number, number, number, number];
  const inner = (): boolean => forbiddenV4(w6 >> 8, w6 & 0xff, w7 >> 8);
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0) {
    if (w5 === 0xffff) return inner(); // mapped
    if (w5 === 0) return true; // ::, ::1 and the deprecated compatible form
  }
  if (w0 === 0x64 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) return inner(); // NAT64
  if ((w0 & 0xfe00) === 0xfc00) return true; // unique-local
  if ((w0 & 0xffc0) === 0xfe80) return true; // link-local
  if ((w0 & 0xff00) === 0xff00) return true; // multicast
  if (w0 === 0x2001 && w1 === 0x0db8) return true; // documentation
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) return true; // discard
  return false;
}
