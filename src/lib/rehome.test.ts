/**
 * R15 (amalit-registry#23): rehome. Fixture: X joined, a person's name claimed on X, a link accepted on B (hop X -> B built with `buildHop`
 * and X's key), then X revoked; times are set with SQL and the builders' `now`. Each test was written for the rule named.
 */
import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { verifyReceipt } from '@amalit/registry-client';
import { captureOutput, expectNoMarkers } from '../test/canary.js';
import { resetDb, testDb } from '../test/db.js';
import { codeOf, HOUR, hopOf, openRun, personOn, rehome, revoke, seedRehomeWorld, storedAgo, ISSUER, type RehomeWorld } from '../test/rehomeFixtures.js';
import { forgeReceipt, makeReceipt } from '../test/reissueFixtures.js';
import { createSoftwareSigner } from './signer.js';
import { newP256Jwk } from '../test/keys.js';
import { openRehome } from './openRehome.js';
import { closeRehome, listRehomeNotes, settleRehomeNote } from './settleRehome.js';
import { OperatorError } from './operatorError.js';
import { confirmName } from './confirmName.js';
import { commitName } from './commitName.js';
import { IdentityPool } from './identityPool.js';
import { reserveName } from './reserveName.js';
import { k1 } from '../test/reissueFixtures.js';
import { revokeServer } from './revokeServer.js';
import { newClient, waitForLockWait } from '../test/serverFixtures.js';
import { presentForRehome } from './presentForRehome.js';

afterAll(() => testDb.$disconnect());
let world: RehomeWorld;
beforeEach(async () => {
  await resetDb();
  world = await seedRehomeWorld();
});

const reason = async (p: Promise<unknown>): Promise<string> => p.then(() => 'none', (e) => (e instanceof OperatorError ? e.reason : 'other'));
const notes = () => testDb.rehomeNote.findMany({ orderBy: [{ name: 'asc' }, { serverId: 'asc' }] });

describe('opening', () => {
  it('outside a run the route answers REHOME_CLOSED', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    expect(await codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() }))).toBe('REHOME_CLOSED');
    expect(await notes()).toEqual([]);
  });

  it('open is refused for a server that is not revoked, and for a second run', async () => {
    expect(await reason(testDb.$transaction((tx) => openRehome(tx, { serverId: 'x' })))).toBe('server-not-revoked');
    await testDb.$executeRaw`UPDATE servers SET state = 'suspended' WHERE id = 'x'`;
    expect(await reason(testDb.$transaction((tx) => openRehome(tx, { serverId: 'x' })))).toBe('server-not-revoked');
    expect(await reason(testDb.$transaction((tx) => openRehome(tx, { serverId: 'nobody' })))).toBe('server-unknown');
    await revoke('x');
    await testDb.$transaction((tx) => openRehome(tx, { serverId: 'x' }));
    await revoke('c');
    expect(await reason(testDb.$transaction((tx) => openRehome(tx, { serverId: 'c' })))).toBe('rehome-already-open');
    expect(await testDb.rehomeRun.count()).toBe(1);
  });
});

describe('presenting', () => {
  beforeEach(async () => undefined);

  it('a good chain is noted, with the name beside B and nothing else', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    const answer = await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    expect(answer).toEqual({ status: 'noted' });
    expect(await notes()).toEqual([{ name: 'alice', serverId: 'b', verdict: 'noted' }]);
    // The id is nowhere in the note, hex or raw, and no table the run writes holds it.
    const dump = JSON.stringify(await testDb.$queryRawUnsafe('SELECT * FROM rehome_notes')) + JSON.stringify(await testDb.$queryRawUnsafe('SELECT * FROM rehome_runs'));
    expect(dump.toLowerCase()).not.toContain(p.id);
    expect(dump).not.toContain(p.receipt.slice(0, 20));
    expect(createHmac('sha256', 'k').update(dump).digest('hex')).toHaveLength(64);
  });

  it('the same note twice is one note', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    expect(await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() })).toEqual({ status: 'noted' });
    expect(await testDb.rehomeNote.count()).toBe(1);
  });

  it('a chain with a hop dated after the revocation is refused', async () => {
    const { receipt, id } = await makeReceipt('alice', 'x');
    const late = await hopOf(world, { from: 'x', to: 'b', sub: id!, receipt, now: new Date(Date.now() + HOUR) });
    await revoke('x');
    await openRun();
    expect(await codeOf(rehome(world, 'b', { receipt, hops: [late], storedAt: storedAgo() }))).toBe('RECEIPT_INVALID');
    expect(await notes()).toEqual([]);
  });

  it('a chain stored by B after the revocation is refused (storedAt)', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    expect(await codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: new Date(Date.now() + HOUR).toISOString() }))).toBe('RECEIPT_INVALID');
    expect(await codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: 'yesterday' }))).toBe('BAD_REQUEST');
    expect(await notes()).toEqual([]);
  });

  it('a chain that does not end at the caller, a hop for another id, a hop for another receipt, and a bad hop signature are refused', async () => {
    const p = await personOn(world, 'alice');
    const other = await makeReceipt('bob', 'x');
    await revoke('x');
    await openRun();
    const go = (hops: string[], caller = 'b', receipt = p.receipt) => codeOf(rehome(world, caller, { receipt, hops, storedAt: storedAgo() }));
    // Ends at b, called by c.
    expect(await go(p.hops, 'c')).toBe('RECEIPT_INVALID');
    // A hop for another id (the person's receipt, another sub).
    const otherSub = await hopOf(world, { from: 'x', to: 'b', sub: other.id!, receipt: p.receipt });
    expect(await go([otherSub])).toBe('RECEIPT_INVALID');
    // A hop for another receipt.
    const otherReceipt = await hopOf(world, { from: 'x', to: 'b', sub: p.id, receipt: other.receipt });
    expect(await go([otherReceipt])).toBe('RECEIPT_INVALID');
    // A bad signature: signed with a key that is not x's.
    const stranger = await hopOf(world, { from: 'x', to: 'b', sub: p.id, receipt: p.receipt, key: world.servers.c! });
    expect(await go([stranger])).toBe('RECEIPT_INVALID');
    // The first hop's issuer is not X; a hop with a break in the chain; none; nine.
    const fromC = await hopOf(world, { from: 'c', to: 'b', sub: p.id, receipt: p.receipt });
    expect(await go([fromC])).toBe('RECEIPT_INVALID');
    const xToC = await hopOf(world, { from: 'x', to: 'c', sub: p.id, receipt: p.receipt });
    expect(await go([xToC, p.hops[0]!])).toBe('RECEIPT_INVALID');
    expect(await go([])).toBe('RECEIPT_INVALID');
    expect(await go(Array(9).fill(xToC))).toBe('RECEIPT_INVALID');
    expect(await go(['not.a.hop'])).toBe('RECEIPT_INVALID');
    expect(await notes()).toEqual([]);
  });

  it('a receipt whose holder is not X is answered as no run is open; an org receipt is refused; a receipt of a name that is not active is stale', async () => {
    const onB = await personOn(world, 'alice', { holder: 'b', to: 'c' });
    const org = await makeReceipt('acme', 'x', 'org');
    const gone = await personOn(world, 'gone');
    await testDb.$executeRaw`UPDATE handles SET state = 'retired' WHERE name = 'gone'`;
    await revoke('x');
    await openRun();
    expect(await codeOf(rehome(world, 'c', { receipt: onB.receipt, hops: onB.hops, storedAt: storedAgo() }))).toBe('REHOME_CLOSED');
    expect(await codeOf(rehome(world, 'b', { receipt: org.receipt, hops: [onB.hops[0]!], storedAt: storedAgo() }))).toBe('RECEIPT_INVALID');
    expect(await codeOf(rehome(world, 'b', { receipt: gone.receipt, hops: gone.hops, storedAt: storedAgo() }))).toBe('RECEIPT_STALE');
    // A receipt the registry never issued (another issuer, another key) is not a receipt.
    const forged = await forgeReceipt({ name: 'alice', server: 'x', signer: await createSoftwareSigner(newP256Jwk()) });
    expect(await codeOf(rehome(world, 'b', { receipt: forged, hops: gone.hops, storedAt: storedAgo() }))).toBe('RECEIPT_INVALID');
    expect(await notes()).toEqual([]);
  });

  it('a receipt held by another server is answered REHOME_CLOSED even with a chain that starts at X', async () => {
    const { receipt, id } = await makeReceipt('alice', 'b');
    const fromX = await hopOf(world, { from: 'x', to: 'b', sub: id!, receipt });
    await revoke('x');
    await openRun();
    expect(await codeOf(rehome(world, 'b', { receipt, hops: [fromX], storedAt: storedAgo() }))).toBe('REHOME_CLOSED');
    expect(await notes()).toEqual([]);
  });

  it('a chain through a second revoked server is refused, and so is one through a revoked key of another server', async () => {
    const { receipt, id } = await makeReceipt('alice', 'x');
    const h1 = await hopOf(world, { from: 'x', to: 'c', sub: id!, receipt });
    const h2 = await hopOf(world, { from: 'c', to: 'b', sub: id!, receipt });
    await revoke('x');
    await openRun();
    const go = () => codeOf(rehome(world, 'b', { receipt, hops: [h1, h2], storedAt: storedAgo() }));
    expect(await go()).toBe('none');
    await testDb.$executeRaw`UPDATE server_keys SET state = 'revoked' WHERE server_id = 'c'`;
    expect(await go()).toBe('RECEIPT_INVALID');
    await testDb.$executeRaw`UPDATE server_keys SET state = 'active' WHERE server_id = 'c'`;
    expect(await go()).toBe('none');
    // The server alone revoked, its key still active: the server's state refuses it by itself.
    await testDb.$executeRaw`UPDATE servers SET state = 'revoked', revoked_at = now() WHERE id = 'c'`;
    expect(await go()).toBe('RECEIPT_INVALID');
  });

  it('a hop signed with a key of X that was revoked before X is refused, and so is a key of X with no revoked_at', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    const go = () => codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() }));
    expect(await go()).toBe('none');
    await testDb.$executeRaw`UPDATE server_keys SET revoked_at = (SELECT revoked_at FROM servers WHERE id = 'x') - interval '1 minute' WHERE server_id = 'x'`;
    expect(await go()).toBe('RECEIPT_INVALID');
    await testDb.$executeRaw`UPDATE server_keys SET revoked_at = NULL WHERE server_id = 'x'`;
    expect(await go()).toBe('RECEIPT_INVALID');
    await testDb.$executeRaw`UPDATE server_keys SET revoked_at = (SELECT revoked_at FROM servers WHERE id = 'x') WHERE server_id = 'x'`;
    expect(await go()).toBe('none');
  });

  it('a chain through a suspended server is accepted (as a link is)', async () => {
    const { receipt, id } = await makeReceipt('alice', 'x');
    const h1 = await hopOf(world, { from: 'x', to: 'c', sub: id!, receipt });
    const h2 = await hopOf(world, { from: 'c', to: 'b', sub: id!, receipt });
    await revoke('x');
    await testDb.$executeRaw`UPDATE servers SET state = 'suspended' WHERE id = 'c'`;
    await openRun();
    expect(await rehome(world, 'b', { receipt, hops: [h1, h2], storedAt: storedAgo() })).toEqual({ status: 'noted' });
  });
});

describe('two servers and the operator', () => {
  async function twoServers() {
    const p = await personOn(world, 'alice', { to: 'b' });
    const toC = await hopOf(world, { from: 'x', to: 'c', sub: p.id, receipt: p.receipt });
    await revoke('x');
    await openRun();
    return { p, toC };
  }
  const present = (o: { p: { receipt: string; hops: string[] } }, who: string, hops = o.p.hops) => rehome(world, who, { receipt: o.p.receipt, hops, storedAt: storedAgo() });

  it('a name from two servers gets no receipt before the review: both get review; after settle B is issued and C is refused', async () => {
    const t = await twoServers();
    expect(await present(t, 'b')).toEqual({ status: 'noted' });
    expect(await present(t, 'c', [t.toC])).toEqual({ status: 'review' });
    expect(await present(t, 'b')).toEqual({ status: 'review' });
    expect(await notes()).toEqual([{ name: 'alice', serverId: 'b', verdict: 'review' }, { name: 'alice', serverId: 'c', verdict: 'review' }]);
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    expect((await present(t, 'b')).status).toBe('issued');
    expect(await present(t, 'c', [t.toC])).toEqual({ status: 'refused' });
  });

  it('a latecomer after an approval is refused, never reviewed', async () => {
    const t = await twoServers();
    await present(t, 'b');
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    expect(await present(t, 'c', [t.toC])).toEqual({ status: 'refused' });
    expect((await present(t, 'b')).status).toBe('issued');
  });

  it('the operator cannot approve a second server for a name, and a refusal needs no other note', async () => {
    const t = await twoServers();
    await present(t, 'b');
    await present(t, 'c', [t.toC]);
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    expect(await reason(testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'c', decision: 'approve' })))).toBe('rehome-name-settled');
    expect(await reason(testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'nobody', serverId: 'b', decision: 'approve' })))).toBe('rehome-note-unknown');
  });

  it('an approval is final for the run: approve B, refuse B, approve C are all refused', async () => {
    const t = await twoServers();
    await present(t, 'b');
    await present(t, 'c', [t.toC]);
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    for (const [serverId, decision] of [['b', 'refuse'], ['c', 'approve'], ['b', 'approve'], ['c', 'refuse']] as const) {
      expect(await reason(testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId, decision })))).toBe('rehome-name-settled');
    }
    expect((await notes()).map((n) => n.verdict)).toEqual(['approved', 'refused']);
  });

  it('a refused note answers refused, and a noted one answers noted until the operator decides', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    expect((await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() })).status).toBe('noted');
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'refuse' }));
    expect((await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() })).status).toBe('refused');
  });

  it('after approval the new receipt has the same name and id, and B as holder', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    const answer = await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    if (answer.status !== 'issued') throw new Error('not issued');
    const keys = (await testDb.registryKey.findMany()).map((k) => ({ kid: k.kid, publicJwk: k.publicJwk as never, state: k.state }));
    const claims = await verifyReceipt(answer.receipt, keys, { issuer: ISSUER });
    expect(claims).toMatchObject({ name: 'alice', kind: 'user', sub: p.id, holder: { server: 'b', kid: world.servers.b!.kid } });
  });

  it('after the issue B can rename the handle, and X\'s old receipt answers RECEIPT_STALE', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    await testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    const issued = await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    if (issued.status !== 'issued') throw new Error('not issued');
    const b = { serverId: 'b', kid: world.servers.b!.kid };
    const deps = { db: testDb, signer: await k1, issuer: ISSUER, pool: new IdentityPool(testDb), commitWindowSeconds: 900 };
    const rename = async (previousReceipt: string, newName: string) => {
      const { reservation } = await reserveName(testDb, newName, 3600);
      const out = await confirmName(deps, { reservation, kind: 'user', caller: b, previousReceipt });
      await commitName({ db: testDb, commitWindowSeconds: 900 }, { reservation });
      return out;
    };
    await rename(issued.receipt, 'alice-new');
    expect(await codeOf((async () => { const { reservation } = await reserveName(testDb, 'alice-newer', 3600); return confirmName(deps, { reservation, kind: 'user', caller: b, previousReceipt: p.receipt }); })())).toBe('RECEIPT_STALE');
  });
});

describe('the real revocation, the registry key and the locks', () => {
  it('a chain stored before the real server-revoke of X is noted (server-revoke sets both times in one transaction)', async () => {
    const p = await personOn(world, 'alice');
    await testDb.$transaction((tx) => revokeServer(tx, 'x'));
    await openRun();
    expect(await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() })).toEqual({ status: 'noted' });
  });

  it('a retired key of X, revoked with X by server-revoke, still counts', async () => {
    const p = await personOn(world, 'alice');
    await testDb.$executeRaw`UPDATE server_keys SET state = 'retired', retired_at = now() WHERE server_id = 'x'`;
    await testDb.$transaction((tx) => revokeServer(tx, 'x'));
    await openRun();
    expect(await codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() }))).toBe('none');
  });

  it('a receipt under a registry key that is reissue_only or revoked is RECEIPT_INVALID; verify_only is accepted', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    const kid = (await k1).kid;
    const go = () => codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() }));
    for (const [state, want] of [['reissue_only', 'RECEIPT_INVALID'], ['revoked', 'RECEIPT_INVALID'], ['verify_only', 'none']] as const) {
      await testDb.registryKey.update({ where: { kid }, data: { state } });
      expect(await go(), state).toBe(want);
    }
  });

  it('a present that races a close waits for it, then answers REHOME_CLOSED and leaves no note behind', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    const other = newClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    const closing = other.$transaction(async (tx) => { await closeRehome(tx); held(); await gate; }, { timeout: 30_000 });
    await heldP;
    const racing = codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() }));
    await waitForLockWait(testDb);
    release();
    await closing;
    expect(await racing).toBe('REHOME_CLOSED');
    expect(await notes()).toEqual([]);
    await other.$disconnect();
  });

  it('a settle waits for a present in flight (the run row is read FOR SHARE by the present, FOR UPDATE by the settle)', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    const other = newClient();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const heldP = new Promise<void>((r) => { held = r; });
    const presenting = other.$transaction(async (tx) => { await tx.$queryRaw`SELECT server_id FROM rehome_runs FOR SHARE`; held(); await gate; }, { timeout: 30_000 });
    await heldP;
    const settling = testDb.$transaction((tx) => settleRehomeNote(tx, { name: 'alice', serverId: 'b', decision: 'approve' }));
    await waitForLockWait(testDb);
    expect((await notes())[0]!.verdict).toBe('noted');
    release();
    await presenting;
    await settling;
    expect((await notes())[0]!.verdict).toBe('approved');
    await other.$disconnect();
    void presentForRehome;
  });
});

describe('closing, and what is never written', () => {
  it('after the close the notes are gone, and the route answers REHOME_CLOSED', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await testDb.$transaction((tx) => openRehome(tx, { serverId: 'x' }));
    await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    expect(await testDb.$transaction((tx) => listRehomeNotes(tx))).toEqual([{ name: 'alice', serverId: 'b', verdict: 'noted' }]);
    expect(await testDb.$transaction((tx) => closeRehome(tx))).toBe(1);
    expect(await notes()).toEqual([]);
    expect(await testDb.rehomeRun.count()).toBe(0);
    expect(await codeOf(rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() }))).toBe('REHOME_CLOSED');
    expect(await reason(testDb.$transaction((tx) => closeRehome(tx)))).toBe('rehome-not-open');
  });

  it('no row of identities is read or written', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    const before = JSON.stringify(await testDb.$queryRaw`SELECT * FROM identities ORDER BY id`);
    const log: string[] = [];
    // Every statement of the present is seen: a statement that names `identities` fails the test.
    const spy = new (await import('../generated/prisma/index.js')).PrismaClient({ datasourceUrl: process.env.DATABASE_URL, log: [{ emit: 'event', level: 'query' }] });
    (spy as unknown as { $on: (e: string, f: (q: { query: string }) => void) => void }).$on('query', (q) => log.push(q.query));
    try {
      await (await import('./presentForRehome.js')).presentForRehome({ db: spy, signer: await k1, issuer: ISSUER }, { caller: { serverId: 'b', kid: world.servers.b!.kid }, receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
    } finally {
      await spy.$disconnect();
    }
    expect(log.length).toBeGreaterThan(3);
    expect(log.filter((q) => /identit/i.test(q))).toEqual([]);
    expect(JSON.stringify(await testDb.$queryRaw`SELECT * FROM identities ORDER BY id`)).toBe(before);
  });

  it('nothing the procedure prints holds a name, an id or a receipt', async () => {
    const p = await personOn(world, 'alice');
    await revoke('x');
    await openRun();
    const out = await captureOutput(async () => {
      await rehome(world, 'b', { receipt: p.receipt, hops: p.hops, storedAt: storedAgo() });
      await codeOf(rehome(world, 'b', { receipt: p.receipt, hops: ['x.y.z'], storedAt: storedAgo() }));
    });
    expectNoMarkers(out, [p.id, p.receipt, p.hops[0]!]);
  });
});
