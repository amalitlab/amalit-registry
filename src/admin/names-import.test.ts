/** R11 (amalit-registry#19): `pnpm admin:names-import`. One event row, counts and line numbers only, never a name. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { namesImport } from './namesImportScript.js';
import { executeAdmin } from './runAdmin.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'op' };
const dir = mkdtempSync(join(tmpdir(), 'reg-names-'));
const fileOf = (text: string): string => {
  const p = join(dir, `n-${Math.random().toString(16).slice(2)}.txt`);
  writeFileSync(p, text);
  return p;
};
const run = (text: string, flags: string[] = ['--as', 'retired']) => executeAdmin(namesImport, ['--file', fileOf(text), ...flags], env);
const events = () => testDb.operatorEvent.findMany({ orderBy: { id: 'asc' } });
const state = async (name: string) => (await testDb.$queryRaw<{ s: string }[]>`SELECT state::text AS s FROM handles WHERE name = ${name}`)[0]?.s ?? null;
const rows = async () => testDb.handle.count();
const SEAL = `decode(repeat('ab', 32), 'hex')`;

describe('names-import', () => {
  it('loads the file and writes exactly one event, in the same transaction, with counts and no name; prints ok and the counts', async () => {
    const out = await run('first-name\nsecond-name\nthird-name\n');
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    expect(out.more).toEqual(expect.arrayContaining(['inserted: 3', 'taken-over: 0', 'present: 0', 'invalid: 0', 'conflicts: 0', 'lines: 3']));
    expect(await state('first-name')).toBe('retired');
    const [e, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ actor: 'op', action: 'names-import', targetKind: 'names', target: 'retired', detail: { inserted: 3, takenOver: 0, present: 0, invalid: 0, conflicts: 0, lines: 3 } });
  });

  it('a trailing newline is not a line', async () => {
    expect((await run('a-name\n')).more).toContain('lines: 1');
    expect((await run('another-name')).more).toContain('lines: 1');
  });

  it('writes no name, no file path and no hash: not in the event row, not in the output, not in a log', async () => {
    const markers = ['zq-marker-alpha', 'zq-marker-beta', 'Zq-Marker-Bad', 'zq-marker-held'];
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('zq-marker-held', 'reserved', ${SEAL}, now() + interval '1 hour')`);
    const path = fileOf(`${markers.join('\n')}\n`);
    let result: Awaited<ReturnType<typeof executeAdmin>> | undefined;
    const captured = await captureOutput(async () => {
      result = await executeAdmin(namesImport, ['--file', path, '--as', 'retired', '--skip-invalid'], env);
    });
    expectNoMarkers(captured, markers);
    const everything = JSON.stringify([result, await events()], (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    for (const m of markers) expect(everything).not.toContain(m);
    expect(everything).not.toContain(path);
    expect(everything).not.toContain(dir);
    expect(result).toMatchObject({ code: 1, line: 'failed: names-conflicts' });
  });

  it('a second run of the same file changes nothing and still writes its own event', async () => {
    const text = 'one-name\ntwo-name\n';
    await run(text);
    const before = await rows();
    const out = await run(text);
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    expect(out.more).toEqual(expect.arrayContaining(['inserted: 0', 'present: 2']));
    expect(await rows()).toBe(before);
    expect(await events()).toHaveLength(2);
  });

  it('--as reserved loads reserved words, and the event target is reserved', async () => {
    expect(await run('word-one\nword-two\n', ['--as', 'reserved'])).toMatchObject({ code: 0, line: 'ok' });
    expect(await state('word-one')).toBe('reserved');
    expect((await events())[0]).toMatchObject({ target: 'reserved' });
  });
});

describe('--dry-run', () => {
  it('loads nothing and writes no event, and prints the counts a real run would give', async () => {
    const before = await rows();
    const out = await run('dry-one\ndry-two\n', ['--as', 'retired', '--dry-run']);
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    expect(out.more).toEqual(expect.arrayContaining(['inserted: 2', 'dry-run: nothing was written']));
    expect(await rows()).toBe(before);
    expect(await events()).toEqual([]);
  });

  it('still reports a conflict, with the non-zero exit, and still writes nothing', async () => {
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    const before = await rows();
    const out = await run('is-active\nfresh-one\n', ['--as', 'retired', '--dry-run']);
    expect(out).toMatchObject({ code: 1, line: 'failed: names-conflicts' });
    expect(out.more).toContain('conflict lines: 1');
    expect(await rows()).toBe(before);
    expect(await events()).toEqual([]);
  });
});

describe('invalid lines', () => {
  it('without --skip-invalid: nothing loads, no event, exit 1, and the line numbers are printed, never the names', async () => {
    const before = await rows();
    const out = await run('good-one\nBad Name\ngood-two\ntmp-abc\n');
    expect(out).toMatchObject({ code: 1, line: 'failed: names-invalid' });
    expect(out.more).toEqual(expect.arrayContaining(['invalid: 2', 'invalid lines: 2 4', 'inserted: 0']));
    expect(JSON.stringify(out)).not.toMatch(/Bad Name|tmp-abc|good-one/);
    expect(await rows()).toBe(before);
    expect(await events()).toEqual([]);
  });

  it('with --skip-invalid: the other lines load, the event counts the invalid ones, exit 0', async () => {
    const out = await run('good-one\nBad Name\ngood-two\n', ['--as', 'retired', '--skip-invalid']);
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    expect(out.more).toEqual(expect.arrayContaining(['inserted: 2', 'invalid: 1', 'invalid lines: 2']));
    expect((await events())[0]!.detail).toMatchObject({ inserted: 2, invalid: 1 });
  });
});

describe('conflicts (the gate\'s condition 1)', () => {
  it('a live reservation and an active name are left alone and reported by line: the rest loads, the event is written, exit 1', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('being-held', 'reserved', ${SEAL}, now() + interval '1 hour')`);
    await testDb.$executeRaw`INSERT INTO handles (name, state) VALUES ('is-active', 'active')`;
    const out = await run('new-one\nbeing-held\nis-active\nnew-two\n');
    expect(out).toMatchObject({ code: 1, line: 'failed: names-conflicts' });
    expect(out.more).toEqual(expect.arrayContaining(['inserted: 2', 'present: 0', 'conflicts: 2', 'conflict lines: 2 3']));
    expect(await state('new-one')).toBe('retired');
    expect(await state('being-held')).toBe('reserved');
    expect(await state('is-active')).toBe('active');
    expect((await events())[0]!.detail).toMatchObject({ inserted: 2, conflicts: 2 });
  });

  it('an expired reservation is taken over and ends retired: counted, not a conflict, exit 0', async () => {
    await testDb.$executeRawUnsafe(`INSERT INTO handles (name, state, reservation_hash, reservation_expires_at) VALUES ('was-held', 'reserved', ${SEAL}, now() - interval '1 hour')`);
    const out = await run('was-held\n');
    expect(out).toMatchObject({ code: 0, line: 'ok' });
    expect(out.more).toEqual(expect.arrayContaining(['taken-over: 1', 'conflicts: 0']));
    expect(await state('was-held')).toBe('retired');
  });
});

describe('the arguments', () => {
  // The file exists in every case that names one, so the refusal can only come from the flag check, not from an unreadable file.
  it.each([
    ['no --file', () => ['--as', 'retired']],
    ['no --as', () => ['--file', fileOf('a-name\n')]],
    ['an unknown --as', () => ['--file', fileOf('a-name\n'), '--as', 'active']],
    ['an unknown flag', () => ['--file', fileOf('a-name\n'), '--as', 'retired', '--force']],
    ['--dry-run given a value', () => ['--file', fileOf('a-name\n'), '--as', 'retired', '--dry-run', 'yes']],
    ['--skip-invalid given a value', () => ['--file', fileOf('a-name\n'), '--as', 'retired', '--skip-invalid', 'yes']],
  ])('%s: failed: BAD_REQUEST, and nothing is written', async (_label, argv) => {
    const before = await rows();
    const out = await executeAdmin(namesImport, argv(), env);
    expect(out).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await events()).toEqual([]);
    expect(await rows()).toBe(before);
  });

  it('a file that cannot be read: failed: BAD_REQUEST, and the path is not printed', async () => {
    const missing = join(dir, 'nope', 'secret-path.txt');
    const out = await executeAdmin(namesImport, ['--file', missing, '--as', 'retired'], env);
    expect(out).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(JSON.stringify(out)).not.toContain('secret-path');
  });

  it('no operator: refused before the file is read', async () => {
    expect(await executeAdmin(namesImport, ['--file', fileOf('a-name\n'), '--as', 'retired'], { DATABASE_URL: process.env.DATABASE_URL })).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
  });
});
