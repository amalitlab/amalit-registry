/**
 * `admin:events`, as a module so a test can import it: `events.ts` only runs it. Prints the newest `operator_events` rows. Read-only:
 * it writes no event.
 *
 * Not masked (#30 item 8, ruled at the gate): `target` and `detail` are printed as stored. The operator reads a table they can query
 * anyway, and a masked target would hide what was blocked or reserved. What protects people is U10: no row holds both a name and
 * an id, and no event has free text (src/lib/operatorEventVocabulary.ts). What IS done is that the line cannot be forged.
 */
import type { AdminContext } from './runAdmin.js';
import { RegistryError } from '../lib/errors.js';

/** `--limit`: a string of ASCII digits worth 1 to 1000. A bare `--limit` (the flag with no value) used to read as 1. */
export function parseLimit(raw: string | true | undefined): number {
  if (raw === undefined) return 50;
  if (typeof raw !== 'string' || !/^[0-9]{1,6}$/.test(raw)) throw new RegistryError('BAD_REQUEST');
  const n = Number(raw);
  if (n < 1 || n > 1000) throw new RegistryError('BAD_REQUEST');
  return n;
}

/**
 * A value as one cell: every control character (C0, DEL, C1 including CSI, and the line and paragraph separators) and every
 * format character (Unicode category Cf: the bidirectional controls, the zero-width characters, the soft hyphen, the byte order
 * mark, the tag characters) is written as `\uXXXX`, or `\u{XXXXX}` above U+FFFF. So a tab or a newline inside a value cannot forge a
 * cell or a row, an escape cannot drive the operator's terminal, and an invisible character cannot reorder or hide what is read
 * (#49). The code point is read with `codePointAt`: `charCodeAt` would give only the first half of a character above U+FFFF, and
 * different tag characters would come out the same.
 */
export function printable(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, (c) => {
    const cp = c.codePointAt(0)!;
    return cp > 0xffff ? `\\u{${cp.toString(16)}}` : `\\u${cp.toString(16).padStart(4, '0')}`;
  });
}

interface EventRow {
  id: bigint;
  createdAt: Date;
  actor: string;
  action: string;
  targetKind: string;
  target: string;
  detail: unknown;
}

export function eventLine(r: EventRow): string {
  const detail = r.detail === null || r.detail === undefined ? '' : JSON.stringify(r.detail);
  return [String(r.id), r.createdAt.toISOString(), r.actor, r.action, r.targetKind, r.target, detail].map(printable).join('\t');
}

export async function events({ db, args }: AdminContext): Promise<void> {
  const limit = parseLimit(args.limit);
  const rows = await db.operatorEvent.findMany({ orderBy: { id: 'desc' }, take: limit });
  for (const r of rows) console.log(eventLine(r));
}
