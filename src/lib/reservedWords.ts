/**
 * The ten words the registry reserves from the first migration on: the spec's five (`cor:urn:010:01`: `ama`, `hrn`,
 * `urn`, `platform`, `server`) and the server pool's five. Keep in step with the seed in
 * prisma/migrations/*_schema/migration.sql; src/test/schema.test.ts compares the two.
 */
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
