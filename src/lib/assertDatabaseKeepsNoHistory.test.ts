import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { captureOutput } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { newP256Jwk } from '../test/keys.js';
import {
  assertDatabaseKeepsNoHistory,
  DatabaseKeepsHistoryError,
  findHistoryViolations,
  HISTORY_RULES,
  readDatabaseSettings,
  type DatabaseSettings,
} from './assertDatabaseKeepsNoHistory.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SOCKETS = fileURLToPath(new URL('../test/fixtures/reportSockets.mjs', import.meta.url));

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

/** A database that keeps no history: every setting at the value the rules ask for, nothing loaded, nothing published. */
const SAFE: DatabaseSettings = {
  settings: {
    log_statement: 'none',
    log_min_duration_statement: '-1',
    log_min_duration_sample: '-1',
    log_transaction_sample_rate: '0',
    log_parameter_max_length_on_error: '0',
    log_error_verbosity: 'terse',
    track_commit_timestamp: 'off',
    shared_preload_libraries: '',
    session_preload_libraries: '',
  },
  extensions: ['plpgsql'],
  publications: [],
  logicalSlots: 0,
};

/** SAFE with some settings changed. */
function unsafe(settings: Record<string, string | null> = {}, rest: Partial<Omit<DatabaseSettings, 'settings'>> = {}): DatabaseSettings {
  return { ...SAFE, ...rest, settings: { ...SAFE.settings, ...settings } };
}

describe('findHistoryViolations', () => {
  it('names no rule for a database that keeps no history', () => {
    expect(findHistoryViolations(SAFE)).toEqual([]);
  });

  it('has five rules, in this order', () => {
    expect([...HISTORY_RULES]).toEqual(['statement-logging', 'parameter-logging', 'commit-timestamps', 'audit-extension', 'replicated-tables']);
  });

  it.each([
    ['log_statement ddl', unsafe({ log_statement: 'ddl' }), 'statement-logging'],
    ['log_statement mod', unsafe({ log_statement: 'mod' }), 'statement-logging'],
    ['log_statement all', unsafe({ log_statement: 'all' }), 'statement-logging'],
    ['log_min_duration_statement 0', unsafe({ log_min_duration_statement: '0' }), 'statement-logging'],
    ['log_min_duration_statement 250', unsafe({ log_min_duration_statement: '250' }), 'statement-logging'],
    ['log_min_duration_sample 0', unsafe({ log_min_duration_sample: '0' }), 'statement-logging'],
    ['log_transaction_sample_rate 0.01', unsafe({ log_transaction_sample_rate: '0.01' }), 'statement-logging'],
    ['log_transaction_sample_rate 1', unsafe({ log_transaction_sample_rate: '1' }), 'statement-logging'],
    ['log_parameter_max_length_on_error -1', unsafe({ log_parameter_max_length_on_error: '-1' }), 'parameter-logging'],
    ['log_parameter_max_length_on_error 64', unsafe({ log_parameter_max_length_on_error: '64' }), 'parameter-logging'],
    ['log_error_verbosity default', unsafe({ log_error_verbosity: 'default' }), 'parameter-logging'],
    ['log_error_verbosity verbose', unsafe({ log_error_verbosity: 'verbose' }), 'parameter-logging'],
    ['track_commit_timestamp on', unsafe({ track_commit_timestamp: 'on' }), 'commit-timestamps'],
    ['pgaudit preloaded', unsafe({ shared_preload_libraries: 'pgaudit' }), 'audit-extension'],
    ['auto_explain preloaded for sessions', unsafe({ session_preload_libraries: 'auto_explain' }), 'audit-extension'],
    ['pg_stat_statements among others', unsafe({ shared_preload_libraries: 'pg_cron, pg_stat_statements' }), 'audit-extension'],
    ['a quoted library with its directory', unsafe({ shared_preload_libraries: "'$libdir/pgaudit'" }), 'audit-extension'],
    ['a library with its extension', unsafe({ shared_preload_libraries: 'pg_stat_statements.so' }), 'audit-extension'],
    ['pgaudit installed', unsafe({}, { extensions: ['plpgsql', 'pgaudit'] }), 'audit-extension'],
    ['pg_stat_statements installed', unsafe({}, { extensions: ['pg_stat_statements'] }), 'audit-extension'],
    ['a publication for all tables', unsafe({}, { publications: [{ name: 'p', allTables: true, tables: [] }] }), 'replicated-tables'],
    ['a publication covering handles', unsafe({}, { publications: [{ name: 'p', allTables: false, tables: ['handles'] }] }), 'replicated-tables'],
    ['a publication covering identities', unsafe({}, { publications: [{ name: 'p', allTables: false, tables: ['other', 'identities'] }] }), 'replicated-tables'],
    ['a logical replication slot', unsafe({}, { logicalSlots: 1 }), 'replicated-tables'],
  ] as const)('%s violates %s only', (_why, settings, rule) => {
    expect(findHistoryViolations(settings)).toEqual([rule]);
  });

  it('a publication of other tables, or a physical slot only, is not a violation', () => {
    expect(findHistoryViolations(unsafe({}, { publications: [{ name: 'p', allTables: false, tables: ['servers', 'handles_archive'] }] }))).toEqual([]);
  });

  it('names each violated rule once, in the rules\' order', () => {
    const many = unsafe(
      { log_statement: 'all', log_min_duration_statement: '0', track_commit_timestamp: 'on', log_error_verbosity: 'verbose' },
      { logicalSlots: 2, extensions: ['pgaudit'] },
    );
    expect(findHistoryViolations(many)).toEqual(['statement-logging', 'parameter-logging', 'commit-timestamps', 'audit-extension', 'replicated-tables']);
  });

  it.each([
    ['log_statement', 'statement-logging'],
    ['log_min_duration_statement', 'statement-logging'],
    ['log_min_duration_sample', 'statement-logging'],
    ['log_transaction_sample_rate', 'statement-logging'],
    ['log_parameter_max_length_on_error', 'parameter-logging'],
    ['log_error_verbosity', 'parameter-logging'],
    ['track_commit_timestamp', 'commit-timestamps'],
    ['shared_preload_libraries', 'audit-extension'],
    ['session_preload_libraries', 'audit-extension'],
  ])('a setting the role cannot read (%s) counts as a violation of %s', (name, rule) => {
    expect(findHistoryViolations(unsafe({ [name]: null }))).toEqual([rule]);
    const absent = { ...SAFE, settings: Object.fromEntries(Object.entries(SAFE.settings).filter(([k]) => k !== name)) };
    expect(findHistoryViolations(absent)).toEqual([rule]);
  });

  it('a list the role cannot read (extensions, publications, slots) counts as a violation too', () => {
    expect(findHistoryViolations({ ...SAFE, extensions: null })).toEqual(['audit-extension']);
    expect(findHistoryViolations({ ...SAFE, publications: null })).toEqual(['replicated-tables']);
    expect(findHistoryViolations({ ...SAFE, logicalSlots: null })).toEqual(['replicated-tables']);
  });
});

/** A database whose answers are `settings`: it tells the four reads apart by the table the statement names. */
function fakeDb(settings: DatabaseSettings, fail: 'settings' | 'extensions' | 'publications' | 'slots' | null = null) {
  return {
    $queryRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      const part = sql.includes('pg_settings') ? 'settings' : sql.includes('pg_extension') ? 'extensions' : sql.includes('pg_replication_slots') ? 'slots' : 'publications';
      if (part === fail) throw new Error('permission denied for the marker-name relation');
      if (part === 'settings') return Object.entries(settings.settings).filter(([, v]) => v !== null).map(([name, setting]) => ({ name, setting }));
      if (part === 'extensions') return (settings.extensions ?? []).map((name) => ({ name }));
      if (part === 'slots') return [{ n: BigInt(settings.logicalSlots ?? 0) }];
      return (settings.publications ?? []).map((p) => ({ name: p.name, all_tables: p.allTables, tables: p.tables }));
    },
  } as unknown as Parameters<typeof readDatabaseSettings>[0];
}

describe('readDatabaseSettings', () => {
  it('reads the settings the rules judge, the extensions, the publications and the logical slots', async () => {
    const read = await readDatabaseSettings(fakeDb(unsafe({ log_statement: 'all' }, { extensions: ['pgaudit'], logicalSlots: 3, publications: [{ name: 'p', allTables: false, tables: ['handles'] }] })));
    expect(read.settings.log_statement).toBe('all');
    expect(read.extensions).toEqual(['pgaudit']);
    expect(read.logicalSlots).toBe(3);
    expect(read.publications).toEqual([{ name: 'p', allTables: false, tables: ['handles'] }]);
  });

  it('a read that fails leaves that part unread (null), never a guess', async () => {
    expect((await readDatabaseSettings(fakeDb(SAFE, 'extensions'))).extensions).toBeNull();
  });

  it('counts the logical slots of this database only: the query is scoped with current_database() (pinned by its text, as a second database cannot be made here)', async () => {
    const seen: string[] = [];
    const db = { $queryRaw: async (strings: TemplateStringsArray) => { seen.push(strings.join('?')); return [{ n: 0n }]; } } as unknown as Parameters<typeof readDatabaseSettings>[0];
    await readDatabaseSettings(db);
    const slots = seen.filter((q) => q.includes('pg_replication_slots'));
    expect(slots).toHaveLength(1);
    expect(slots[0]).toMatch(/slot_type = 'logical'/);
    expect(slots[0]).toMatch(/database = current_database\(\)/);
    expect((await readDatabaseSettings(fakeDb(SAFE, 'publications'))).publications).toBeNull();
    expect((await readDatabaseSettings(fakeDb(SAFE, 'slots'))).logicalSlots).toBeNull();
    const none = await readDatabaseSettings(fakeDb(SAFE, 'settings'));
    expect(Object.values(none.settings).every((v) => v === null)).toBe(true);
  });

  it('on the real test database: every setting is a string, the lists are lists', async () => {
    const read = await readDatabaseSettings(testDb);
    for (const name of Object.keys(SAFE.settings)) expect(typeof read.settings[name]).toBe('string');
    expect(Array.isArray(read.extensions)).toBe(true);
    expect(Array.isArray(read.publications)).toBe(true);
    expect(typeof read.logicalSlots).toBe('number');
    expect(read.extensions).toContain('plpgsql');
  });

  it('on the real database: a setting changed for one transaction is seen', async () => {
    await testDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('log_min_duration_statement', '0', true)`;
      const read = await readDatabaseSettings(tx);
      expect(read.settings.log_min_duration_statement).toBe('0');
      expect(findHistoryViolations(read)).toContain('statement-logging');
    });
    expect((await readDatabaseSettings(testDb)).settings.log_min_duration_statement).toBe('-1');
  });

  it.each(['handles', 'identities'])('on the real database: a publication of %s is seen, and one of another table is not a violation', async (table) => {
    const pub = `canary_pub_${table}`;
    try {
      await testDb.$executeRawUnsafe(`CREATE PUBLICATION ${pub} FOR TABLE ${table}`);
      const read = await readDatabaseSettings(testDb);
      expect(read.publications?.find((p) => p.name === pub)?.tables).toContain(table);
      expect(findHistoryViolations(read)).toContain('replicated-tables');
    } finally {
      await testDb.$executeRawUnsafe(`DROP PUBLICATION IF EXISTS ${pub}`);
    }
    try {
      await testDb.$executeRawUnsafe(`CREATE PUBLICATION ${pub} FOR TABLE servers`);
      expect(findHistoryViolations(await readDatabaseSettings(testDb))).not.toContain('replicated-tables');
    } finally {
      await testDb.$executeRawUnsafe(`DROP PUBLICATION IF EXISTS ${pub}`);
    }
  });

  it('on the real database: a publication for all tables is seen', async () => {
    try {
      await testDb.$executeRawUnsafe('CREATE PUBLICATION canary_pub_all FOR ALL TABLES');
      expect(findHistoryViolations(await readDatabaseSettings(testDb))).toContain('replicated-tables');
    } finally {
      await testDb.$executeRawUnsafe('DROP PUBLICATION IF EXISTS canary_pub_all');
    }
  });
});

describe('assertDatabaseKeepsNoHistory', () => {
  const BAD = unsafe({ log_statement: 'all', track_commit_timestamp: 'on' });

  it('does nothing, and logs nothing, for a database that keeps no history', async () => {
    const captured = await captureOutput(() => assertDatabaseKeepsNoHistory(fakeDb(SAFE), { NODE_ENV: 'production' }));
    expect(captured.logs).toBe('');
  });

  it.each(['production', 'Production', 'prod', 'PRODUCTION', '', ' production ', undefined, 'staging'])('refuses with NODE_ENV %j', async (nodeEnv) => {
    const err = (await assertDatabaseKeepsNoHistory(fakeDb(BAD), { NODE_ENV: nodeEnv }).catch((e: unknown) => e)) as DatabaseKeepsHistoryError;
    expect(err).toBeInstanceOf(DatabaseKeepsHistoryError);
    expect(err.rules).toEqual(['statement-logging', 'commit-timestamps']);
    // The message is names only: no setting, no value.
    expect(err.message).toBe('database.keeps_history: statement-logging, commit-timestamps');
  });

  it.each(['development', 'test', ' test '])('with NODE_ENV %j logs one warning with the rule names and goes on', async (nodeEnv) => {
    const captured = await captureOutput(() => assertDatabaseKeepsNoHistory(fakeDb(BAD), { NODE_ENV: nodeEnv }));
    const lines = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', msg: 'database.keeps_history', rules: ['statement-logging', 'commit-timestamps'] });
    expect(captured.logs).not.toContain('"all"');
  });

  it('refuses in production for a part it cannot read, and never writes the database\'s own error text', async () => {
    for (const part of ['settings', 'extensions', 'publications', 'slots'] as const) {
      const captured = await captureOutput(async () => {
        const err = (await assertDatabaseKeepsNoHistory(fakeDb(SAFE, part), { NODE_ENV: 'production' }).catch((e: unknown) => e)) as DatabaseKeepsHistoryError;
        expect(err).toBeInstanceOf(DatabaseKeepsHistoryError);
        expect(err.rules.length).toBeGreaterThan(0);
        expect(err.message).not.toContain('marker-name');
      });
      expect(captured.logs + captured.stderr).not.toContain('marker-name');
    }
  });
});

/** Boots `src/index.ts` against the test database with the given environment; returns what it printed. */
function boot(env: Record<string, string | undefined>) {
  const base: Record<string, string | undefined> = {
    DATABASE_URL: process.env.DATABASE_URL,
    REGISTRY_PUBLIC_URL: 'https://registry.example',
    PORT: '0',
    LOG_LEVEL: 'silent',
    PATH: process.env.PATH,
  };
  const merged = { ...base, ...env };
  for (const k of Object.keys(merged)) if (merged[k] === undefined) delete merged[k];
  return spawnSync(process.execPath, ['--import', SOCKETS, '--import', 'tsx', 'src/index.ts'], { cwd: ROOT, env: merged as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60_000 });
}

describe('src/index.ts', () => {
  // The test database is a stock PostgreSQL: its `log_error_verbosity` is `default`, so the check has something to refuse.
  // A server whose database is set up as the promise asks (`terse`) would not refuse here; the test then has nothing to pin.
  it('refuses to start in production-like environments on a database that keeps history, before opening a port', async () => {
    const read = await readDatabaseSettings(testDb);
    if (findHistoryViolations(read).length === 0) return;
    const names = findHistoryViolations(read).join(', ');
    for (const nodeEnv of ['production', 'Production', 'prod', undefined]) {
      const r = boot({ NODE_ENV: nodeEnv, SIGNER: 'kms', KMS_KEY_ID: 'arn:aws:kms:test:000000000000:key/canary' });
      expect(r.status, `NODE_ENV ${String(nodeEnv)}`).toBe(1);
      expect(r.stderr, `NODE_ENV ${String(nodeEnv)}`).toMatch(new RegExp(`^database\\.keeps_history: ${names}$`, 'm'));
      expect(r.stderr).not.toContain('canary.listen');
      expect(r.stderr).not.toContain('signer.');
    }
  }, 120_000);

  it('in development and test it warns once with the rule names and goes on (here: to the next check)', async () => {
    const read = await readDatabaseSettings(testDb);
    const rules = findHistoryViolations(read);
    if (rules.length === 0) return;
    const jwk = newP256Jwk();
    const r = boot({ NODE_ENV: 'test', SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk), LOG_LEVEL: 'warn' });
    // It went on: the empty registry_keys table refuses the signer, the check after this one.
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^signer\.not_current$/m);
    const warnings = r.stdout.split('\n').filter((l) => l.includes('database.keeps_history'));
    expect(warnings).toHaveLength(1);
    expect(JSON.parse(warnings[0]!)).toMatchObject({ msg: 'database.keeps_history', rules });
  }, 60_000);
});
