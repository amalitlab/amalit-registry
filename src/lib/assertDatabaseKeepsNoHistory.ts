/**
 * The boot check of U7 (R10): the database keeps no statement history. The promise page says "the service refuses to start
 * if that history is switched on", so this refuses everywhere except in development and test (`isDevelopmentEnvironment`:
 * `Production`, `prod`, an empty and an unset `NODE_ENV` all refuse). In development and test it logs one warning with the
 * rule names and goes on.
 *
 * Called at boot, after the configuration check and before the signer is made and the port opens; `src/index.ts` prints
 * `database.keeps_history: <rule names>` and exits 1. The line holds rule names only, never a setting or a value.
 *
 * What it can see is what the database reports about itself: `pg_settings`, the extensions installed, the publications and
 * the logical replication slots. It does not see the database host's own log files, the proxy in front of the registry or the
 * backups: R12's runbook covers those. A setting, list or slot the service's role cannot read counts as a violation.
 *
 * The settings that stand for each condition of the plan are a choice of R10, checked against the documentation of PostgreSQL 17:
 *
 * | rule | violated when |
 * |---|---|
 * | `statement-logging` | `log_statement` is not `none`; `log_min_duration_statement` or `log_min_duration_sample` is not `-1`; `log_transaction_sample_rate` is above 0 |
 * | `parameter-logging` | `log_parameter_max_length_on_error` is not `0`; `log_error_verbosity` is not `terse` (a constraint error's `DETAIL` holds the row's values) |
 * | `commit-timestamps` | `track_commit_timestamp` is not `off` |
 * | `audit-extension` | `pgaudit`, `auto_explain` or `pg_stat_statements` is in `shared_preload_libraries` or `session_preload_libraries`, or installed |
 * | `replicated-tables` | a publication covers `handles` or `identities` (by name or `FOR ALL TABLES`), or a logical replication slot exists for this database |
 *
 * Left out on purpose: `log_min_error_statement` (default `error`) logs the text of a failing statement. The registry's statements are
 * parameterised and its values are logged only through `log_parameter_max_length_on_error`, which `parameter-logging` requires to be `0`, so
 * there is no value to log today; a statement built with an inlined literal would change that, and would be a review finding.
 */
import type { PrismaClient } from '../generated/prisma/index.js';
import { isDevelopmentEnvironment } from './devEnvironment.js';
import { log } from './log.js';

/** The rules, in the order they are named. */
export const HISTORY_RULES = ['statement-logging', 'parameter-logging', 'commit-timestamps', 'audit-extension', 'replicated-tables'] as const;
export type HistoryRule = (typeof HISTORY_RULES)[number];

/** What the rules judge. A `null` is a part the role could not read. */
export interface DatabaseSettings {
  /** `pg_settings.setting` by name; a name missing from the answer, or `null`, was not readable. */
  settings: Record<string, string | null>;
  extensions: string[] | null;
  publications: { name: string; allTables: boolean; tables: string[] }[] | null;
  /** Logical replication slots of this database. */
  logicalSlots: number | null;
}

/** The settings the rules read. */
const SETTING_NAMES = [
  'log_statement',
  'log_min_duration_statement',
  'log_min_duration_sample',
  'log_transaction_sample_rate',
  'log_parameter_max_length_on_error',
  'log_error_verbosity',
  'track_commit_timestamp',
  'shared_preload_libraries',
  'session_preload_libraries',
] as const;

/** The two tables the promise is about. */
const PROTECTED_TABLES = ['handles', 'identities'];
/** The libraries and extensions that keep statements or plans. */
const AUDIT_LIBRARIES = ['pgaudit', 'auto_explain', 'pg_stat_statements'];

/** Only what the checks need of a database client: a transaction client or a Prisma client. */
export type SettingsReader = Pick<PrismaClient, '$queryRaw'>;

/** One read that may fail (a role that cannot see the view): `null` then, never a guess. */
async function tryRead<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

export async function readDatabaseSettings(db: SettingsReader): Promise<DatabaseSettings> {
  const names = [...SETTING_NAMES];
  const settingRows = await tryRead(() => db.$queryRaw<{ name: string; setting: string | null }[]>`SELECT name, setting FROM pg_settings WHERE name = ANY(${names}::text[])`);
  const settings: Record<string, string | null> = {};
  for (const name of SETTING_NAMES) settings[name] = settingRows?.find((r) => r.name === name)?.setting ?? null;
  const extensionRows = await tryRead(() => db.$queryRaw<{ name: string }[]>`SELECT extname AS name FROM pg_extension`);
  const publicationRows = await tryRead(
    () => db.$queryRaw<{ name: string; all_tables: boolean; tables: string[] | null }[]>`
      SELECT p.pubname AS name, p.puballtables AS all_tables,
             COALESCE(array_agg(t.tablename) FILTER (WHERE t.tablename IS NOT NULL), ARRAY[]::name[])::text[] AS tables
      FROM pg_publication p LEFT JOIN pg_publication_tables t ON t.pubname = p.pubname
      GROUP BY p.pubname, p.puballtables`,
  );
  const slotRows = await tryRead(() => db.$queryRaw<{ n: bigint | number }[]>`SELECT count(*) AS n FROM pg_replication_slots WHERE slot_type = 'logical' AND database = current_database()`);
  return {
    settings,
    extensions: extensionRows?.map((r) => r.name) ?? null,
    publications: publicationRows?.map((r) => ({ name: r.name, allTables: r.all_tables, tables: r.tables ?? [] })) ?? null,
    logicalSlots: slotRows === null ? null : Number(slotRows[0]?.n ?? 0),
  };
}

/** A library list as PostgreSQL writes it: `'$libdir/pgaudit', pg_cron`, one name each, without quotes, directory or `.so`. */
function librariesOf(...lists: (string | null)[]): string[] {
  return lists
    .flatMap((list) => (list ?? '').split(','))
    .map((item) => item.trim().replace(/^["']+|["']+$/g, '').replace(/^\$libdir\//, '').replace(/\.so$/, '').trim().toLowerCase())
    .filter((item) => item !== '');
}

/** The rules a database breaks, by name, once each, in {@link HISTORY_RULES}' order. Pure: it reads nothing. */
export function findHistoryViolations(found: DatabaseSettings): HistoryRule[] {
  const value = (name: string): string | null => found.settings[name] ?? null;
  const not = (name: string, expected: string): boolean => value(name) !== expected;
  const above0 = (name: string): boolean => {
    const v = value(name);
    return v === null || !(Number(v) === 0);
  };
  const violated = new Set<HistoryRule>();
  if (not('log_statement', 'none') || not('log_min_duration_statement', '-1') || not('log_min_duration_sample', '-1') || above0('log_transaction_sample_rate')) {
    violated.add('statement-logging');
  }
  if (not('log_parameter_max_length_on_error', '0') || not('log_error_verbosity', 'terse')) violated.add('parameter-logging');
  if (not('track_commit_timestamp', 'off')) violated.add('commit-timestamps');
  const preloaded = value('shared_preload_libraries') === null || value('session_preload_libraries') === null;
  const libraries = librariesOf(value('shared_preload_libraries'), value('session_preload_libraries'));
  if (preloaded || found.extensions === null || libraries.some((l) => AUDIT_LIBRARIES.includes(l)) || found.extensions.some((e) => AUDIT_LIBRARIES.includes(e.toLowerCase()))) {
    violated.add('audit-extension');
  }
  if (
    found.publications === null ||
    found.logicalSlots === null ||
    found.logicalSlots > 0 ||
    found.publications.some((p) => p.allTables || p.tables.some((t) => PROTECTED_TABLES.includes(t)))
  ) {
    violated.add('replicated-tables');
  }
  return HISTORY_RULES.filter((rule) => violated.has(rule));
}

/** Its message is the fixed line the process prints, rule names only: `database.keeps_history: <rule>, <rule>`. */
export class DatabaseKeepsHistoryError extends Error {
  readonly rules: HistoryRule[];
  constructor(rules: HistoryRule[]) {
    super(`database.keeps_history: ${rules.join(', ')}`);
    this.name = 'DatabaseKeepsHistoryError';
    this.rules = rules;
  }
}

/**
 * Reads the database's settings and refuses (throws {@link DatabaseKeepsHistoryError}) when a rule is broken, unless
 * `env.NODE_ENV` is development or test: there it logs one warning with the rule names and returns.
 */
export async function assertDatabaseKeepsNoHistory(db: SettingsReader, env: { NODE_ENV?: string | undefined }): Promise<void> {
  const rules = findHistoryViolations(await readDatabaseSettings(db));
  if (rules.length === 0) return;
  if (isDevelopmentEnvironment(env.NODE_ENV)) {
    log.warn({ rules }, 'database.keeps_history');
    return;
  }
  throw new DatabaseKeepsHistoryError(rules);
}
