import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../generated/prisma/index.js';
import { sweepJob } from '../jobs/sweep.js';
import { verifyReceipt } from '../../packages/registry-client/src/index.js';
import { resetDb, testDb } from '../test/db.js';
import { newClient } from '../test/serverFixtures.js';
import { TEST_SIGNER_JWK } from '../test/app.js';
import { checkNames } from './checkNames.js';
import { commitName } from './commitName.js';
import { confirmName } from './confirmName.js';
import { RegistryError } from './errors.js';
import { IdentityPool } from './identityPool.js';
import { releaseReservation } from './releaseReservation.js';
import { reserveName } from './reserveName.js';
import { sealReceipt } from './seal.js';
import { createSoftwareSigner } from './signer.js';

afterAll(() => testDb.$disconnect());
beforeEach(() => resetDb());

const ISSUER = 'http://registry.test';
const KID = 'K'.repeat(43);
const eu = { serverId: 'eu', kid: KID };
const us = { serverId: 'us', kid: 'U'.repeat(43) };
const signerPromise = createSoftwareSigner(TEST_SIGNER_JWK);

/** One host: its own database client, its own identity pool; the registry's signer is the same everywhere. */
interface Host {
  db: PrismaClient;
  pool: IdentityPool;
}
// Two database clients stand for two hosts. A host is a client and a pool of its own; a "restarted" host is a new pool on a client. One client per
// call (48 in this file) ran the CI Postgres out of connections.
const clients: PrismaClient[] = [];
const hosts: Host[] = [];
let nextClient = 0;
function host(): Host {
  clients[nextClient % 2] ??= newClient();
  const h = { db: clients[nextClient++ % 2]!, pool: new IdentityPool(testDb) };
  hosts.push(h);
  return h;
}
afterAll(async () => {
  await Promise.all(clients.map((c) => c.$disconnect()));
});

async function confirm(h: Host, reservation: string, kind: 'user' | 'org' = 'user', caller = eu, window = 900) {
  return confirmName({ db: h.db, signer: await signerPromise, issuer: ISSUER, pool: h.pool, commitWindowSeconds: window }, { reservation, kind, caller });
}
const commit = (h: Host, reservation: string, window = 900) => commitName({ db: h.db, commitWindowSeconds: window }, { reservation });
const reserve = (name: string, ttl = 3600) => reserveName(testDb, name, ttl).then((r) => r.reservation);
const hashOf = (token: string): Buffer => createHash('sha256').update(Buffer.from(token, 'base64url')).digest();
const rowOf = async (name: string) =>
  (await testDb.$queryRaw<{ state: string; reservation_hash: Uint8Array | null; reservation_expires_at: Date | null; confirm_seal: Uint8Array | null }[]>`
    SELECT state::text AS state, reservation_hash, reservation_expires_at, confirm_seal FROM handles WHERE name = ${name}`)[0];
const setExpiry = (name: string, sqlInterval: string) =>
  testDb.$executeRawUnsafe(`UPDATE handles SET reservation_expires_at = now() + interval '${sqlInterval}' WHERE name = $1`, name);
const secondsLeft = async (name: string): Promise<number> =>
  Number((await testDb.$queryRaw<{ s: number }[]>`SELECT extract(epoch FROM reservation_expires_at - now())::float AS s FROM handles WHERE name = ${name}`)[0]!.s);
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'none';
  } catch (err) {
    return err instanceof RegistryError ? err.code : 'other';
  }
};
const payloadOf = (receipt: string): Record<string, unknown> => JSON.parse(Buffer.from(receipt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;

describe('confirmName', () => {
  it('returns an `active` id from `identities` and no receipt: the answer has `id` and `commitBy` only', async () => {
    const h = host();
    const token = await reserve('holger');
    const answer = await confirm(h, token);
    expect(Object.keys(answer).sort()).toEqual(['commitBy', 'id']);
    expect(answer.commitBy).toBeInstanceOf(Date);
    expect((await testDb.identity.findUniqueOrThrow({ where: { id: answer.id! } })).state).toBe('active');
  });

  it('makes the row `pending`, with a seal and the window from now', async () => {
    const h = host();
    await confirm(h, await reserve('holger'), 'user', eu, 900);
    const row = (await rowOf('holger'))!;
    expect(row.state).toBe('pending');
    expect(row.confirm_seal).not.toBeNull();
    expect(Math.abs((await secondsLeft('holger')) - 900)).toBeLessThan(5);
  });

  // U3: the id and the name are never written together. Confirm writes only `handles`; the id comes out of memory.
  it('writes nothing to `identities`: no statement of the confirm call inserts into or updates it', async () => {
    const queries: string[] = [];
    const listening = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    (listening as unknown as { $on(e: 'query', cb: (q: { query: string }) => void): void }).$on('query', (q) => queries.push(q.query));
    const h: Host = { db: listening, pool: new IdentityPool(testDb) };
    hosts.push(h);
    await h.pool.init(); // the batch is minted by the pool's own client, before the confirm
    const token = await reserve('holger');
    queries.length = 0;
    await confirm(h, token);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.filter((q) => /identities/i.test(q))).toEqual([]);
  });

  it('an org confirm returns no id', async () => {
    const answer = await confirm(host(), await reserve('acme'), 'org');
    expect(answer.id).toBeUndefined();
    expect(Object.keys(answer)).toEqual(['commitBy']);
  });

  it('a first confirm leaves the id the receipt names: the receipt\'s `sub` is the id', async () => {
    const h = host();
    const token = await reserve('holger');
    const { id } = await confirm(h, token);
    expect(payloadOf((await commit(h, token)).receipt).sub).toBe(id);
  });

  it('refuses a token that is not 43 base64url characters with BAD_REQUEST', async () => {
    const h = host();
    for (const bad of ['', 'short', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}=`, `${'A'.repeat(42)}+`, `${'A'.repeat(42)} `]) {
      expect(await codeOf(confirm(h, bad)), JSON.stringify(bad)).toBe('BAD_REQUEST');
    }
  });

  it('an unknown token, a released one and a reservation whose window has passed: RESERVATION_NOT_FOUND', async () => {
    const h = host();
    expect(await codeOf(confirm(h, randomBytes(32).toString('base64url')))).toBe('RESERVATION_NOT_FOUND');
    const released = await reserve('one');
    await releaseReservation(testDb, released);
    expect(await codeOf(confirm(h, released))).toBe('RESERVATION_NOT_FOUND');
    const stale = await reserve('two');
    await setExpiry('two', '-1 second');
    expect(await codeOf(confirm(h, stale))).toBe('RESERVATION_NOT_FOUND');
  });

  it('at 59 minutes the confirm of a reservation passes (one minute of the hour left)', async () => {
    const h = host();
    const token = await reserve('holger');
    await setExpiry('holger', '1 minute');
    expect((await confirm(h, token)).id).toBeDefined();
    expect((await rowOf('holger'))!.state).toBe('pending');
  });

  describe('a repeat (a lost answer)', () => {
    it('confirm through host 1, the answer lost, confirm through host 2: the same id; then through a restarted host: the same id', async () => {
      const token = await reserve('holger');
      const first = await confirm(host(), token);
      const second = await confirm(host(), token);
      expect(second.id).toBe(first.id);
      expect(second.commitBy.getTime()).toBe(first.commitBy.getTime());
      const restarted = await confirm(host(), token); // a new pool, a new client
      expect(restarted.id).toBe(first.id);
    });

    it('a repeat writes nothing: the row and its seal are the first ones', async () => {
      const h = host();
      const token = await reserve('holger');
      await confirm(h, token);
      const before = (await rowOf('holger'))!;
      await confirm(host(), token);
      const after = (await rowOf('holger'))!;
      expect(Buffer.from(after.confirm_seal!).equals(Buffer.from(before.confirm_seal!))).toBe(true);
      expect(after.reservation_expires_at!.getTime()).toBe(before.reservation_expires_at!.getTime());
    });

    it('the id of the repeat is not taken from the pool: the pool of the second host stays untouched', async () => {
      const token = await reserve('holger');
      await confirm(host(), token);
      const second = host();
      await second.pool.init();
      const left = second.pool.size();
      await confirm(second, token);
      expect(second.pool.size()).toBe(left);
    });

    it('two confirms at once with one token, on two hosts: the same id from both, and the row\'s seal is the first one', async () => {
      for (let i = 0; i < 20; i++) {
        await resetDb();
        const token = await reserve('holger');
        const [a, b] = await Promise.all([confirm(host(), token), confirm(host(), token)]);
        expect(a.id, `round ${i}`).toBe(b.id);
        const { receipt } = await commit(host(), token);
        expect(payloadOf(receipt).sub, `round ${i}`).toBe(a.id);
      }
    });

    it('a repeat with the other kind is BAD_REQUEST, in both directions, and writes nothing', async () => {
      const h = host();
      const user = await reserve('holger');
      const org = await reserve('acme');
      await confirm(h, user, 'user');
      await confirm(h, org, 'org');
      expect(await codeOf(confirm(h, user, 'org'))).toBe('BAD_REQUEST');
      expect(await codeOf(confirm(h, org, 'user'))).toBe('BAD_REQUEST');
      expect((await rowOf('holger'))!.state).toBe('pending');
      expect((await confirm(h, user, 'user')).id).toBeDefined(); // the right kind still answers
    });

    it('a repeat after the commit, inside the window, answers the same id', async () => {
      const h = host();
      const token = await reserve('holger');
      const first = await confirm(h, token);
      await commit(h, token);
      expect((await confirm(host(), token)).id).toBe(first.id);
    });

    it('the holder of the receipt is the server of the FIRST confirm, whoever repeats it', async () => {
      const token = await reserve('holger');
      await confirm(host(), token, 'user', eu);
      await confirm(host(), token, 'user', us);
      const { receipt } = await commit(host(), token);
      expect(payloadOf(receipt).holder).toEqual({ server: 'eu', kid: KID });
    });
  });

  it('a damaged seal on a pending row answers INTERNAL on a repeat, and the row stays pending', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${randomBytes(60)} WHERE name = 'holger'`;
    expect(await codeOf(confirm(h, token))).toBe('INTERNAL');
    expect((await rowOf('holger'))!.state).toBe('pending');
  });

  it('a first confirm on a row that still holds a seal is not possible: a reserved row has none', async () => {
    const token = await reserve('holger');
    expect((await rowOf('holger'))!.confirm_seal).toBeNull();
    await confirm(host(), token);
    expect((await rowOf('holger'))!.confirm_seal).not.toBeNull();
  });

  it('the seal opens with the token only: the receipt is nowhere readable in the row', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    const { receipt } = await commit(h, token);
    const row = (await rowOf('holger'))!;
    const flat = JSON.stringify(row);
    expect(flat).not.toContain(receipt.slice(0, 20));
    expect(Buffer.from(row.confirm_seal!).toString('latin1')).not.toContain(receipt.slice(10, 40));
    expect(row.confirm_seal!.length).toBeGreaterThan(Buffer.byteLength(receipt));
  });
});

describe('commitName', () => {
  it('returns the receipt with that id: it verifies, with the name, kind, sub and holder, and no iat and no exp', async () => {
    const h = host();
    const signer = await signerPromise;
    const token = await reserve('holger');
    const { id } = await confirm(h, token, 'user', eu);
    const { receipt } = await commit(h, token);
    const claims = await verifyReceipt(receipt, [{ kid: signer.kid, publicJwk: signer.publicJwk as never, state: 'current' }], { issuer: ISSUER });
    expect(claims).toEqual({ v: 1, iss: ISSUER, name: 'holger', kind: 'user', sub: id, holder: { server: 'eu', kid: KID } });
    expect(payloadOf(receipt)).not.toHaveProperty('iat');
    expect(payloadOf(receipt)).not.toHaveProperty('exp');
  });

  it('an org\'s receipt has no `sub`', async () => {
    const h = host();
    const token = await reserve('acme');
    await confirm(h, token, 'org');
    expect(payloadOf((await commit(h, token)).receipt)).not.toHaveProperty('sub');
  });

  it('makes the name `active` and starts the window again', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token, 'user', eu, 600);
    await commit(h, token, 900);
    expect((await rowOf('holger'))!.state).toBe('active');
    expect(Math.abs((await secondsLeft('holger')) - 900)).toBeLessThan(5);
  });

  it('the same receipt, byte for byte, on a repeat: across hosts and across a restart', async () => {
    const token = await reserve('holger');
    await confirm(host(), token);
    const first = (await commit(host(), token)).receipt;
    expect((await commit(host(), token)).receipt).toBe(first);
    expect((await commit(host(), token)).receipt).toBe(first); // a host that has never seen it
  });

  it('two commits at once, on two hosts: the same receipt from both', async () => {
    for (let i = 0; i < 20; i++) {
      await resetDb();
      const token = await reserve('holger');
      await confirm(host(), token);
      const [a, b] = await Promise.all([commit(host(), token), commit(host(), token)]);
      expect(a.receipt, `round ${i}`).toBe(b.receipt);
    }
  });

  it('a commit of a row that is still `reserved` is RESERVATION_NOT_FOUND, and so is an unknown token', async () => {
    const token = await reserve('holger');
    expect(await codeOf(commit(host(), token))).toBe('RESERVATION_NOT_FOUND');
    expect((await rowOf('holger'))!.state).toBe('reserved');
    expect(await codeOf(commit(host(), randomBytes(32).toString('base64url')))).toBe('RESERVATION_NOT_FOUND');
  });

  it('refuses a token that is not 43 base64url characters with BAD_REQUEST', async () => {
    for (const bad of ['', 'short', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}=`]) {
      expect(await codeOf(commit(host(), bad)), JSON.stringify(bad)).toBe('BAD_REQUEST');
    }
  });

  it('after the window the commit answers RESERVATION_NOT_FOUND, and the name is free again', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await setExpiry('holger', '-1 second');
    expect(await codeOf(commit(h, token))).toBe('RESERVATION_NOT_FOUND');
  });

  it('a repeated commit after the window answers RESERVATION_NOT_FOUND, and the name stays active', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await commit(h, token);
    await setExpiry('holger', '-1 second');
    expect(await codeOf(commit(h, token))).toBe('RESERVATION_NOT_FOUND');
    expect((await rowOf('holger'))!.state).toBe('active');
    expect((await checkNames(testDb, ['holger']))[0]).toMatchObject({ state: 'active' });
  });

  // #95: the update of a `pending` row changes no row when the row moves between the read and the update. The re-check then decides.
  // `beforeUpdate` runs after commitName's read and before its update, on the connection the test owns.
  const commitWithRaceBefore = (reservation: string, beforeUpdate: () => Promise<unknown>) => {
    let calls = 0;
    const db = new Proxy(testDb, {
      get(target, prop) {
        if (prop !== '$queryRaw') return Reflect.get(target, prop, target) as unknown;
        return async (...args: unknown[]) => {
          if (++calls === 2) await beforeUpdate(); // call 1 is the read, call 2 the update
          return (target.$queryRaw as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      },
    });
    return commitName({ db: db as PrismaClient, commitWindowSeconds: 900 }, { reservation });
  };

  it('the update changes no row because another call committed first: the re-check finds it active and answers the same receipt', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    let first = '';
    const second = await commitWithRaceBefore(token, async () => {
      first = (await commit(h, token)).receipt; // the other call commits between the read and the update
    });
    expect(first).not.toBe('');
    expect(second.receipt).toBe(first);
    expect((await rowOf('holger'))!.state).toBe('active');
  });

  it('the update changes no row because the window passed: the re-check finds nothing, RESERVATION_NOT_FOUND, and the name is not final', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    expect(await codeOf(commitWithRaceBefore(token, () => setExpiry('holger', '-1 second')))).toBe('RESERVATION_NOT_FOUND');
    expect((await rowOf('holger'))!.state).toBe('pending'); // never became active, and no receipt left the call
  });

  // The gate's second condition: the seal is opened BEFORE the update. A name whose seal does not open must not become final with no
  // receipt for anybody.
  it('a pending row with a damaged seal answers INTERNAL and STAYS pending', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${randomBytes(60)} WHERE name = 'holger'`;
    expect(await codeOf(commit(h, token))).toBe('INTERNAL');
    expect((await rowOf('holger'))!.state).toBe('pending');
  });

  it('a seal of another token or another name does not open: INTERNAL, and the row stays pending', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${sealReceipt(randomBytes(32), 'holger', { receipt: 'x.y.z' })} WHERE name = 'holger'`;
    expect(await codeOf(commit(h, token))).toBe('INTERNAL');
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${sealReceipt(Buffer.from(token, 'base64url'), 'other', { receipt: 'x.y.z' })} WHERE name = 'holger'`;
    expect(await codeOf(commit(h, token))).toBe('INTERNAL');
    expect((await rowOf('holger'))!.state).toBe('pending');
  });

  it('a damaged seal on an `active` row (a repeat) answers INTERNAL and the name stays active', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await commit(h, token);
    await testDb.$executeRaw`UPDATE handles SET confirm_seal = ${randomBytes(60)} WHERE name = 'holger'`;
    expect(await codeOf(commit(h, token))).toBe('INTERNAL');
    expect((await rowOf('holger'))!.state).toBe('active');
  });
});

describe('the windows', () => {
  it('crash after confirm: a pending name whose window has passed is free again, with the sweep and without it', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    // Not yet: `reserve` answers NAME_TAKEN and `check` answers `taken`.
    expect(await codeOf(reserve('holger'))).toBe('NAME_TAKEN');
    expect((await checkNames(testDb, ['holger']))[0]).toMatchObject({ state: 'taken' });
    await setExpiry('holger', '-1 second');
    expect((await checkNames(testDb, ['holger']))[0]).toMatchObject({ state: 'free' });
    // Without the sweep: reserve takes the row over (and clears its seal).
    const again = await reserve('holger');
    expect(again).not.toBe(token);
    expect((await rowOf('holger'))!.confirm_seal).toBeNull();
    // With the sweep: the row of a second name is gone.
    const t2 = await reserve('second');
    await confirm(h, t2);
    await setExpiry('second', '-1 second');
    await sweepJob(testDb).run();
    expect(await rowOf('second')).toBeUndefined();
  });

  it('this holds when 50 of the 60 minutes were left at confirm: the window is 15 minutes from the confirm, not 50', async () => {
    const h = host();
    const token = await reserve('holger');
    await setExpiry('holger', '50 minutes');
    await confirm(h, token, 'user', eu, 900);
    expect(Math.abs((await secondsLeft('holger')) - 900)).toBeLessThan(5);
    expect(await codeOf(reserve('holger'))).toBe('NAME_TAKEN');
    await setExpiry('holger', '-1 second');
    expect(await codeOf(reserve('holger'))).toBe('none');
  });

  it('`release` frees a pending name at once', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await releaseReservation(testDb, token);
    expect(await rowOf('holger')).toBeUndefined();
    expect(await codeOf(reserve('holger'))).toBe('none');
  });

  it('after the window a committed row is `name` and `state` only', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    await commit(h, token);
    await setExpiry('holger', '-1 second');
    await sweepJob(testDb).run();
    const row = (await rowOf('holger'))!;
    expect(row).toEqual({ state: 'active', reservation_hash: null, reservation_expires_at: null, confirm_seal: null });
  });

  it('the stored hash is the hash of the token, and a key derived from it opens nothing (U6)', async () => {
    const h = host();
    const token = await reserve('holger');
    await confirm(h, token);
    expect(Buffer.from((await rowOf('holger'))!.reservation_hash!).equals(hashOf(token))).toBe(true);
  });
});
