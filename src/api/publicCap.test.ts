/**
 * The cap of the damaged-row log, wired in `public.ts`. Its own file because the log is module state (`noteUnreadable` lives for
 * the process): in `public.test.ts` it holds the kids of the other tests, and this test, which fills it, made those depend on their
 * order (#83). A test file has its own module registry, so here the log starts empty and the lines written are exactly the cap.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { redirectLogOutput } from '../lib/log.js';
import { UNREADABLE_LOG_CAP } from './public.js';
import { testApp } from '../test/app.js';
import { resetDb, testDb } from '../test/db.js';
import { call } from '../test/http.js';

afterAll(() => testDb.$disconnect());

describe('the cap of the damaged-row log of GET /.well-known/jwks.json', () => {
  it('is the number the route is wired with: past it a new kid is silent, and one line says so (#78 item 2, #83)', async () => {
    await resetDb();
    const damaged = { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad' };
    await testDb.registryKey.createMany({
      data: Array.from({ length: UNREADABLE_LOG_CAP + 1 }, (_, i) => ({ kid: `cap-probe-${i}`, publicJwk: damaged, state: 'verify_only' as const })),
    });
    const lines: string[] = [];
    const undo = redirectLogOutput({ write: (line) => void lines.push(line) }, 'info');
    try {
      await call(testApp(), 'GET', '/.well-known/jwks.json');
    } finally {
      undo();
    }
    expect(UNREADABLE_LOG_CAP).toBe(1000);
    expect(lines.filter((l) => l.includes('"jwks.row_unreadable"'))).toHaveLength(UNREADABLE_LOG_CAP);
    expect(lines.filter((l) => l.includes('jwks.row_unreadable.cap_reached'))).toHaveLength(1);
  });
});
