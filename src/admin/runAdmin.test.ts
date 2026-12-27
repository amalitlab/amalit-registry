import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { resetDb, testDb } from '../test/db.js';
import { executeAdmin, parseArgs } from './runAdmin.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

const env = { DATABASE_URL: process.env.DATABASE_URL };

describe('runAdmin', () => {
  it('a script without an actor refuses to run and writes nothing', async () => {
    let ran = false;
    const main = async ({ db, actor }: { db: typeof testDb; actor: string }): Promise<void> => {
      ran = true;
      await db.$transaction((tx) => recordOperatorEvent(tx, { actor, action: 'x', targetKind: 'server', target: 'eu' }));
    };
    expect(await executeAdmin(main, [], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(await executeAdmin(main, ['--actor', '  '], env)).toEqual({ code: 1, line: 'failed: BAD_REQUEST' });
    expect(ran).toBe(false);
    expect(await testDb.operatorEvent.count()).toBe(0);
  });

  it('reads the actor from --actor or OPERATOR, runs main and prints ok', async () => {
    const seen: string[] = [];
    const main = async ({ actor, args }: { actor: string; args: Record<string, string | true> }): Promise<void> => {
      seen.push(`${actor}:${JSON.stringify(args)}`);
    };
    expect(await executeAdmin(main, ['--actor', 'ann', '--dry'], env)).toEqual({ code: 0, line: 'ok' });
    expect(await executeAdmin(main, ['--limit', '5'], { ...env, OPERATOR: 'bob' })).toEqual({ code: 0, line: 'ok' });
    expect(seen).toEqual(['ann:{"actor":"ann","dry":true}', 'bob:{"limit":"5"}']);
  });

  it('prints a code and never a message when main fails', async () => {
    const out = await executeAdmin(async () => { throw new Error('secret holger'); }, ['--actor', 'a'], env);
    expect(out).toEqual({ code: 1, line: 'failed: INTERNAL' });
  });

  it('a refused configuration prints the variable names and never a value (#42 item 5)', async () => {
    const out = await executeAdmin(async () => { loadConfig({ DATABASE_URL: 'not-a-url-MARKER', REGISTRY_PUBLIC_URL: 'x' }); }, ['--actor', 'a'], env);
    expect(out).toEqual({ code: 1, line: 'failed: config.invalid: DATABASE_URL KMS_KEY_ID REGISTRY_PUBLIC_URL' });
    expect(out.line).not.toContain('MARKER');
  });

  it('parses --key value and --flag', () => {
    expect(parseArgs(['--a', '1', '--b', '--c', 'x'])).toEqual({ a: '1', b: true, c: 'x' });
    expect(() => parseArgs(['stray'])).toThrow();
  });
});
