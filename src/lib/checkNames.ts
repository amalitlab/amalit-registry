/**
 * `checkNames` (R5a): which of up to 100 names are free. It writes nothing and holds nothing.
 *
 * Per name: an invalid one is its own error entry; a reserved word, a `tmp-` name or a platform name (`isPlatformReservedName`, `amalit.ai` too:
 * the platform's rename does not ask this route) is `taken`; for the rest ONE query reads the rows
 * of all of them: no row, or a `reserved` or `pending` row whose window has passed, is `free`; an `active` row is `active` (the only
 * state that tells `active` from `taken`); anything else (a reserved word, a live reservation, `pending`, `retired`) is `taken`.
 */
import type { Prisma } from '../generated/prisma/index.js';
import { isPlatformReservedName } from './platformNames.js';
import { isTemporaryName, validateRootName } from './validateRootName.js';

export type NameCheck =
  | { name: string; state: 'free' | 'active' | 'taken' }
  | { name: string; error: { code: 'NAME_INVALID' } };

export async function checkNames(db: Prisma.TransactionClient, names: string[]): Promise<NameCheck[]> {
  const verdicts = names.map((name) => ({ name, verdict: validateRootName(name) }));
  const toRead = [...new Set(verdicts.filter((v) => v.verdict === 'ok' && !isTemporaryName(v.name) && !isPlatformReservedName(v.name)).map((v) => v.name))];
  const rows =
    toRead.length === 0
      ? []
      : await db.$queryRaw<{ name: string; state: string; expired: boolean }[]>`
          SELECT name, state::text AS state, COALESCE(reservation_expires_at <= now(), false) AS expired
          FROM handles WHERE name = ANY(${toRead}::text[])`;
  const byName = new Map(rows.map((r) => [r.name, r]));
  return verdicts.map(({ name, verdict }): NameCheck => {
    if (verdict === 'invalid') return { name, error: { code: 'NAME_INVALID' } };
    if (verdict === 'reserved' || isTemporaryName(name) || isPlatformReservedName(name)) return { name, state: 'taken' };
    const row = byName.get(name);
    if (!row) return { name, state: 'free' };
    if (row.state === 'active') return { name, state: 'active' };
    if ((row.state === 'reserved' || row.state === 'pending') && row.expired) return { name, state: 'free' };
    return { name, state: 'taken' };
  });
}
