/**
 * The ten words the registry reserves from the first migration on: the spec's five (`cor:urn:010:01`: `ama`, `hrn`,
 * `urn`, `platform`, `server`) and the server pool's five. Keep in step with the seed in
 * prisma/migrations/*_schema/migration.sql; src/test/schema.test.ts compares the two.
 */
import { Prisma } from '../generated/prisma/index.js';
import { OperatorError } from './operatorError.js';
import { takeNameRow } from './reserveName.js';
import { validateRootName } from './validateRootName.js';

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
 * refuses them. They are the first five of {@link SEED_RESERVED_WORDS}.
 */
export const FIXED_RESERVED_WORDS: readonly string[] = ['ama', 'hrn', 'urn', 'platform', 'server'];

/** A word is a `reserved` row with the other three columns empty. */
const IS_WORD = Prisma.sql`state = 'reserved' AND reservation_hash IS NULL AND reservation_expires_at IS NULL AND confirm_seal IS NULL`;

/**
 * Adds a reserved word for good. `name-invalid` for a name outside the root rule (so a name shaped like an id is refused too);
 * `name-claimed` for a claimed name, that is any existing row. A `reserved` or `pending` row whose window has passed is not claimed:
 * it is taken over by the statement `reserveName` uses ({@link takeNameRow}), with or without the sweep.
 */
export async function reserveWord(tx: Prisma.TransactionClient, word: string): Promise<void> {
  if (validateRootName(word) === 'invalid') throw new OperatorError('name-invalid');
  if ((await takeNameRow(tx, word, null, null)) === null) throw new OperatorError('name-claimed');
}

/**
 * Deletes a reserved word. `fixed-reserved-word` for one of the five fixed words (the library refuses them whatever this table
 * holds, so deleting the row would only hide them from `names-reserved`); `not-a-reserved-word` for anything else that is not a word:
 * a row in another state, a `reserved` row with a window, or no row.
 */
export async function unreserveWord(tx: Prisma.TransactionClient, word: string): Promise<void> {
  if (FIXED_RESERVED_WORDS.includes(word)) throw new OperatorError('fixed-reserved-word');
  const deleted = await tx.$executeRaw`DELETE FROM handles WHERE name = ${word} AND ${IS_WORD}`;
  if (deleted !== 1) throw new OperatorError('not-a-reserved-word');
}

/** The reserved words, in code-unit order. Read-only. */
export async function listReservedWords(db: Prisma.TransactionClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ name: string }[]>`SELECT name FROM handles WHERE ${IS_WORD} ORDER BY name COLLATE "C"`;
  return rows.map((r) => r.name);
}
