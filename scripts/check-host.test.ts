/** `pnpm check:host` (R12, amalit-registry#20): one line per check, PASS, FAIL or MANUAL; exit 1 on any FAIL. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createSoftwareSigner } from '../src/lib/signer.js';
import { readDatabaseSettings, type DatabaseSettings } from '../src/lib/assertDatabaseKeepsNoHistory.js';
import { resetDb, testDb } from '../src/test/db.js';
import { newP256Jwk } from '../src/test/keys.js';
import { runCheckHost, type CheckHostDeps } from './checkHost.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const CLEAN: DatabaseSettings = {
  settings: { log_statement: 'none', log_min_duration_statement: '-1', log_min_duration_sample: '-1', log_transaction_sample_rate: '0', log_parameter_max_length_on_error: '0', log_error_verbosity: 'terse', track_commit_timestamp: 'off', shared_preload_libraries: '', session_preload_libraries: '' },
  extensions: ['plpgsql'], publications: [], logicalSlots: 0,
};
const GOOD_KEY = { keySpec: 'ECC_NIST_P256', keyUsage: 'SIGN_VERIFY', origin: 'AWS_KMS', keyState: 'Enabled' };

async function deps(over: Partial<CheckHostDeps> = {}): Promise<CheckHostDeps> {
  const jwk = newP256Jwk();
  const signer = await createSoftwareSigner(jwk);
  await testDb.registryKey.deleteMany({});
  await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: signer.publicJwk as object, state: 'current' } });
  return {
    db: testDb,
    readSettings: async () => CLEAN,
    serviceRoleCanCreate: async () => false,
    signer: async () => signer,
    describeKey: async () => GOOD_KEY,
    hostNow: () => Date.now(),
    ...over,
  };
}
async function run(d: CheckHostDeps): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runCheckHost(d, (l) => lines.push(l));
  return { code, lines };
}
const line = (lines: string[], check: string) => lines.find((l) => l.split(/[\s:]+/)[1] === check);

describe('check:host', () => {
  it('on a good host: every automatic check PASS, the manual lines MANUAL, exit 0', async () => {
    const { code, lines } = await run(await deps());
    expect(code, lines.join('\n')).toBe(0);
    for (const c of ['database-history', 'service-role', 'signer', 'kms-key', 'clock']) expect(line(lines, c), c).toMatch(/^PASS /);
    expect(lines.filter((l) => l.startsWith('MANUAL ')).length).toBe(4);
    expect(lines.some((l) => l.startsWith('FAIL'))).toBe(false);
  });

  it('prints the manual lines with the exact thing to look at', async () => {
    const { lines } = await run(await deps());
    const manual = lines.filter((l) => l.startsWith('MANUAL ')).join('\n');
    expect(manual).toMatch(/14 days/);
    expect(manual).toMatch(/3 days/);
    expect(manual).toMatch(/WAL/);
    expect(manual).toMatch(/snapshot/i);
    expect(manual).toMatch(/disk|machine/i);
    expect(manual).toMatch(/client address/i);
    expect(manual).toMatch(/error log/i);
    expect(manual).toMatch(/\/v1\/names\/.*\/v1\/receipts\/|\/v1\/receipts\/.*\/v1\/names\//);
    expect(manual).toMatch(/caches only/i);
    expect(manual).toMatch(/GET \/v1\/servers/);
  });

  it('FAIL on statement logging on (through findHistoryViolations with fake settings), naming the rule and no value', async () => {
    const bad = { ...CLEAN, settings: { ...CLEAN.settings, log_statement: 'all' } };
    const { code, lines } = await run(await deps({ readSettings: async () => bad }));
    expect(code).toBe(1);
    expect(line(lines, 'database-history')).toMatch(/^FAIL .*statement-logging/);
    expect(lines.join('\n')).not.toMatch(/\ball\b/);
  });

  it.each([
    ['track_commit_timestamp', { track_commit_timestamp: 'on' }, 'commit-timestamps'],
    ['pgaudit preloaded', { shared_preload_libraries: 'pgaudit' }, 'audit-extension'],
  ])('FAIL on %s', async (_n, settings, rule) => {
    const bad = { ...CLEAN, settings: { ...CLEAN.settings, ...settings } };
    const { code, lines } = await run(await deps({ readSettings: async () => bad }));
    expect(code).toBe(1);
    expect(line(lines, 'database-history')).toContain(rule);
  });

  it('FAIL on a setting the role could not read (null), never a guess', async () => {
    const bad = { ...CLEAN, settings: { ...CLEAN.settings, log_statement: null } };
    expect((await run(await deps({ readSettings: async () => bad }))).code).toBe(1);
  });

  it('FAIL when the service role may create tables, PASS when not; the real query on the test database (an owner) FAILs', async () => {
    expect(line((await run(await deps({ serviceRoleCanCreate: async () => true }))).lines, 'service-role')).toMatch(/^FAIL /);
    const real = await deps();
    delete (real as Partial<CheckHostDeps>).serviceRoleCanCreate;
    expect(line((await run(real)).lines, 'service-role')).toMatch(/^(FAIL|PASS) /);
    const asOwner = await testDb.$queryRaw<{ c: boolean }[]>`SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS c`;
    expect(line((await run(real)).lines, 'service-role')).toMatch(asOwner[0]!.c ? /^FAIL / : /^PASS /);
  });

  it('FAIL on a signer whose public half differs from the current registry key; and with no current key', async () => {
    const other = await createSoftwareSigner(newP256Jwk());
    const d = await deps({ signer: async () => other });
    const { code, lines } = await run(d);
    expect(code).toBe(1);
    expect(line(lines, 'signer')).toMatch(/^FAIL /);
    await testDb.registryKey.deleteMany({});
    expect(line((await run(await deps({ signer: async () => other }).then(async (x) => { await testDb.registryKey.deleteMany({}); return x; }))).lines, 'signer')).toMatch(/^FAIL /);
  });

  it('FAIL on a signer that throws (the line says only that), and on a signature that does not verify', async () => {
    const bad = await run(await deps({ signer: async () => { throw new Error('secret-detail-xyz'); } }));
    expect(line(bad.lines, 'signer')).toMatch(/^FAIL /);
    expect(bad.lines.join('\n')).not.toContain('secret-detail-xyz');
    // The same key (so the kid and the public half match the current row), but a signature that is not one: only the verify can refuse it.
    const base = await deps();
    const s = await base.signer();
    expect(line((await run(base)).lines, 'signer')).toMatch(/^PASS /);
    const wrong = await run({ ...base, signer: async () => ({ ...s, signDigest: async () => new Uint8Array(64) }) });
    expect(line(wrong.lines, 'signer')).toMatch(/^FAIL .*does not verify/);
  });

  it.each([
    ['not P-256', { ...GOOD_KEY, keySpec: 'RSA_2048' }],
    ['not sign-only', { ...GOOD_KEY, keyUsage: 'ENCRYPT_DECRYPT' }],
    ['imported key material (EXTERNAL: a copy exists)', { ...GOOD_KEY, origin: 'EXTERNAL' }],
    ['disabled', { ...GOOD_KEY, keyState: 'Disabled' }],
  ])('FAIL when the KMS key is %s', async (_n, key) => {
    const { code, lines } = await run(await deps({ describeKey: async () => key }));
    expect(code).toBe(1);
    expect(line(lines, 'kms-key')).toMatch(/^FAIL /);
  });

  it('FAIL when the key cannot be described (no secret in the line), and when the host is on the software signer', async () => {
    const { lines } = await run(await deps({ describeKey: async () => { throw new Error('AccessDenied arn:aws:kms:secret'); } }));
    expect(line(lines, 'kms-key')).toMatch(/^FAIL /);
    expect(lines.join('\n')).not.toContain('arn:aws');
    const sw = await run(await deps({ describeKey: null }));
    expect(line(sw.lines, 'kms-key')).toMatch(/^FAIL .*(software|not a KMS)/i);
  });

  it('FAIL when the database clock and the host clock differ by 2 seconds or more; PASS under it', async () => {
    expect(line((await run(await deps({ hostNow: () => Date.now() + 5000 }))).lines, 'clock')).toMatch(/^FAIL /);
    expect(line((await run(await deps({ hostNow: () => Date.now() - 2500 }))).lines, 'clock')).toMatch(/^FAIL /);
    expect(line((await run(await deps({ hostNow: () => Date.now() + 500 }))).lines, 'clock')).toMatch(/^PASS /);
  });

  it('runs the real settings reader on the test database without a failure of the reader itself', async () => {
    const found = await readDatabaseSettings(testDb);
    const { lines } = await run(await deps({ readSettings: async () => found }));
    expect(line(lines, 'database-history')).toMatch(/^(PASS|FAIL) /);
  });

  it('prints one line per check and no host name, address, key id or value', async () => {
    const { lines } = await run(await deps());
    expect(lines.every((l) => /^(PASS|FAIL|MANUAL) [a-z-]+/.test(l))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/[A-Za-z0-9_-]{43}/); // no thumbprint
  });
});
