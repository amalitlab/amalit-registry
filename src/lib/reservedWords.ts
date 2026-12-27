/**
 * The ten words the registry reserves from the first migration on: the spec's five (`cor:urn:010:01`: `ama`, `hrn`,
 * `urn`, `platform`, `server`) and the server pool's five. Keep in step with the seed in
 * prisma/migrations/*_schema/migration.sql; src/test/schema.test.ts compares the two.
 */
import { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { takeNameRow } from './reserveName.js';
import { isTemporaryName, validateRootName } from './validateRootName.js';

export const SEED_RESERVED_WORDS: readonly string[] = [
  'ama',
  'hrn',
  'urn',
  'platform',
  'server',
  'hadron',
  'hadronmemory',
  'hadron-memory',
  'host',
  'staging',
];

/**
 * The five words the spec fixes (`cor:urn:010:01`): the operator's list only ADDS to them (QAHP a, 2026-12-27), so `name-unreserve`
 * refuses them. The URN library refuses other words as well; `unreserveWord` asks it, and this list stays at the five the spec
 * names. They are the first five of {@link SEED_RESERVED_WORDS}.
 */
export const FIXED_RESERVED_WORDS: readonly string[] = ['ama', 'hrn', 'urn', 'platform', 'server'];

/** A word is a `reserved` row with the other three columns empty. */
const IS_WORD = Prisma.sql`state = 'reserved' AND reservation_hash IS NULL AND reservation_expires_at IS NULL AND confirm_seal IS NULL`;

/**
 * Adds a reserved word for good. Refused, in this order:
 *  - `name-invalid` for a `tmp-` name (the registry refuses those for everyone, so a row adds nothing; judged by
 *    {@link isTemporaryName}, never by the library's verdict, which may one day reserve them) and for a name outside the root rule
 *    (so a name shaped like an id is refused too);
 *  - `fixed-reserved-word` for a word the URN library already refuses (the five the spec fixes and its other words): no row of it
 *    could ever be removed, because {@link unreserveWord} refuses it, so none is made;
 *  - `name-claimed` for a claimed name, that is any existing row. A `reserved` or `pending` row whose window has passed is not
 *    claimed: it is taken over by the statement `reserveName` uses ({@link takeNameRow}), with or without the sweep.
 */
export async function reserveWord(tx: Prisma.TransactionClient, word: string): Promise<void> {
  if (isTemporaryName(word)) throw new OperatorError('name-invalid');
  const verdict = validateRootName(word);
  if (verdict === 'invalid') throw new OperatorError('name-invalid');
  if (verdict === 'reserved') throw new OperatorError('fixed-reserved-word');
  if ((await takeNameRow(tx, word, null, null)) === null) throw new OperatorError('name-claimed');
}

/**
 * Deletes a reserved word. `fixed-reserved-word` for the five words the spec fixes and for any other word the URN library reserves:
 * the library refuses those whatever this table holds, so deleting the row would only hide it from `names-reserved` while the name
 * stays taken (#77 item 1). The library's list can change with a version, so it is asked, not copied. A `tmp-` name is the one
 * exception: the registry refuses those for everyone ({@link isTemporaryName}), `reserveWord` no longer makes a row of one, but an
 * earlier release did, and once the library reserves `tmp-` words such a row must still be removable (#92 item 2).
 * `not-a-reserved-word` for anything else that is not a word: a row in another state, a `reserved` row with a window, or no row.
 */
export async function unreserveWord(tx: Prisma.TransactionClient, word: string): Promise<void> {
  const libraryReserves = !isTemporaryName(word) && validateRootName(word) === 'reserved';
  if (FIXED_RESERVED_WORDS.includes(word) || libraryReserves) throw new OperatorError('fixed-reserved-word');
  const deleted = await tx.$executeRaw`DELETE FROM handles WHERE name = ${word} AND ${IS_WORD}`;
  if (deleted !== 1) throw new OperatorError('not-a-reserved-word');
}

/** The reserved words, in code-unit order. Read-only. */
export async function listReservedWords(db: Prisma.TransactionClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`SELECT name FROM handles WHERE ${IS_WORD} ORDER BY name COLLATE "C"`;
  return rows.map((r) => r.name);
}
