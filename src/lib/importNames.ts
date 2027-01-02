/**
 * `importNames` (R11, amalit-registry#19): loads a list of names into `handles` before the first server joins, as `retired` (the
 * names a platform gave up, which no one may claim again: D-2026-12-25-001) or as `reserved` (reserved words). It writes `handles` and
 * nothing else: no identity row, no event (the script writes the one event, in the same transaction).
 *
 * Two passes. The first reads every line (so the line numbers are the file's, blank and `#` lines counted), trims it, and judges it:
 *  - `invalid`: not a root name (upper case too: nothing is lower-cased for the operator), a `tmp-` name (the registry refuses every
 *    such name already, {@link isTemporaryName}), and, for `reserved` only, a word the URN library already reserves (as
 *    `reserveWord` refuses it, `fixed-reserved-word`: no row of it could ever be removed). With `retired` a library-reserved word is
 *    valid and loaded: a retired row for it is harmless.
 *    Any invalid line stops the import and loads nothing, unless `skipInvalid`.
 * The second loads the valid names in batches, ONE statement per batch, all in the caller's transaction (all or nothing). A name that
 * already has a row is judged by what that row is:
 *  - already in the state asked for: `present`. A retired row for `retired`; a reserved WORD (state `reserved`, no window) for `reserved`;
 *  - an expired `reserved` or `pending` reservation: taken over, as {@link takeNameRow} takes it, and ends in the state asked
 *    (`takenOver`). The same predicate as `takeNameRow`'s, so what "expired" means cannot drift;
 *  - anything else (a live reservation, an `active` name, a reserved word under `retired`, a retired name under `reserved`): left as
 *    it is and reported by line number as a `conflict`. The operator deals with those before a server is approved.
 *
 * A platform name ({@link isPlatformReservedName}, amalit-registry#169) is loaded as `retired` without comment (a retired row only adds a
 * refusal). As `reserved` it is loaded too, but its line number is listed (`platformCovered`): a word row that no confirm can reach, which the
 * operator should know of and not find later. Each covered name is listed once, by its first line (#179), and only when the load ran: an
 * import an invalid line stopped (`loaded: false`) loaded nothing, so it lists nothing.
 *
 * No name leaves the database. A batch is sent as one array of names and one of line numbers, bound as parameters, and the answer is
 * counts and line numbers only (U4, U5, U10); `ON CONFLICT` keeps a duplicate key from putting the name in PostgreSQL's own log.
 * A name twice in one file is loaded once; its second line is `present` (or a `conflict` again, where the first was).
 */
import type { Prisma } from '../generated/prisma/index.js';
import { isPlatformReservedName } from './platformNames.js';
import { isTemporaryName, validateRootName } from './validateRootName.js';

export const IMPORT_BATCH_SIZE = 1_000;

export type ImportState = 'retired' | 'reserved';

export interface ImportResult {
  /** False when an invalid line stopped the import (and `skipInvalid` was not set): nothing was loaded. */
  loaded: boolean;
  inserted: number;
  takenOver: number;
  present: number;
  /** 1-based line numbers of the lines that are not loadable. */
  invalid: number[];
  /** 1-based line numbers of names whose row is left as it is: a live reservation, an `active` name, a word or retired row of the other kind. */
  conflicts: number[];
  /**
   * 1-based line numbers of loadable lines whose name is a platform name, for `reserved` only (loaded or left as they are; never an invalid
   * line): the first line of each such name, and empty when `loaded` is false (#179).
   */
  platformCovered: number[];
  /** The lines read, blank and comment lines included. */
  lines: number;
}

const STATE_SQL = { retired: 'retired', reserved: 'reserved' } as const;

export async function importNames(
  tx: Prisma.TransactionClient,
  input: { names: Iterable<string>; as: ImportState; skipInvalid?: boolean },
): Promise<ImportResult> {
  const valid: { name: string; line: number }[] = [];
  const invalid: number[] = [];
  const platformCovered: number[] = [];
  const coveredSeen = new Set<string>();
  let lines = 0;
  for (const raw of input.names) {
    lines += 1;
    const name = raw.trim();
    if (name === '' || name.startsWith('#')) continue;
    const verdict = validateRootName(name);
    const bad = isTemporaryName(name) || verdict === 'invalid' || (verdict === 'reserved' && input.as === 'reserved');
    if (bad) invalid.push(lines);
    else {
      valid.push({ name, line: lines });
      if (input.as === 'reserved' && isPlatformReservedName(name) && !coveredSeen.has(name)) {
        coveredSeen.add(name);
        platformCovered.push(lines);
      }
    }
  }
  const result: ImportResult = { loaded: true, inserted: 0, takenOver: 0, present: 0, invalid, conflicts: [], platformCovered, lines };
  if (invalid.length > 0 && input.skipInvalid !== true) return { ...result, loaded: false, platformCovered: [] };

  const state = STATE_SQL[input.as];
  for (let at = 0; at < valid.length; at += IMPORT_BATCH_SIZE) {
    const batch = valid.slice(at, at + IMPORT_BATCH_SIZE);
    const names = batch.map((b) => b.name);
    const ords = batch.map((b) => b.line);
    const rows = await tx.$queryRaw<{ inserted: number; taken_over: number; conflicts: number[] }[]>`
      WITH input AS (
        SELECT t.name, t.ord FROM unnest(${names}::text[], ${ords}::int[]) AS t(name, ord)
      ), first_of AS (
        SELECT DISTINCT ON (name) name FROM input ORDER BY name, ord
      ), up AS (
        INSERT INTO handles (name, state)
        SELECT name, ${state}::handle_state FROM first_of
        ON CONFLICT (name) DO UPDATE
          SET state = EXCLUDED.state, reservation_hash = NULL, reservation_expires_at = NULL, confirm_seal = NULL
          WHERE handles.state IN ('reserved', 'pending')
            AND handles.reservation_expires_at IS NOT NULL
            AND handles.reservation_expires_at <= now()
        RETURNING name, (xmax = 0) AS inserted
      )
      SELECT
        (SELECT count(*) FROM up WHERE inserted)::int AS inserted,
        (SELECT count(*) FROM up WHERE NOT inserted)::int AS taken_over,
        ARRAY(
          SELECT i.ord FROM input i
          JOIN handles h ON h.name = i.name
          LEFT JOIN up ON up.name = i.name
          WHERE up.name IS NULL
            AND NOT (h.state::text = ${state}
                     AND (${state} = 'retired' OR (h.reservation_hash IS NULL AND h.reservation_expires_at IS NULL AND h.confirm_seal IS NULL)))
          ORDER BY i.ord
        ) AS conflicts`;
    const row = rows[0]!;
    result.inserted += row.inserted;
    result.takenOver += row.taken_over;
    result.conflicts.push(...row.conflicts);
    result.present += batch.length - row.inserted - row.taken_over - row.conflicts.length;
  }
  return result;
}
