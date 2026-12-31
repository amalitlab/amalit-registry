/**
 * The contract suite (R9b, amalit-registry#16): what the registry's API does, as plain statements, run through
 * `RegistryClient` against anything that offers a {@link ContractTarget}: the real registry (this repository's tests) and the
 * fake that servers' own tests use (R9c). If the two disagree, one of them is wrong.
 *
 * It uses the client and the target and nothing else: no database, no import from the registry's `src/`. Import it from
 * `@amalit/registry-client/contract`; it needs `vitest` (an optional peer dependency), which the main entry never loads.
 *
 * Every case makes its own names, so the cases do not depend on each other or on their order, and a target is built once for the
 * whole suite. The suite stays well under the registry's limits: a handful of `check` calls a minute, one added key.
 */
import { randomBytes, type JsonWebKey } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RegistryClient } from '../client.js';
import { receiptHash, verifyReceipt, type RegistryKeyView } from '../receipt.js';
import { generateServerKeyPair } from '../request.js';

export interface ContractTarget {
  /**
   * A client for a joined server. Four exist: `a` (with `can_suspend`), `b` (without), `c` (a claim limit of 2 a day, for the case
   * that exhausts it) and `d` (a server of its own for the case that fills the day's key limit of 5). With `key`, a client that signs
   * with that key instead of the server's own (the case that adds a key).
   */
  client(serverId: string, key?: { kid: string; privateJwk: JsonWebKey }): RegistryClient;
  /** Lets the reservation window (60 minutes) and the commit window (15 minutes) pass: moves every deadline back by `seconds`. */
  advance(seconds: number): Promise<void>;
  /** The registry's keys with their states, from a source that is not the client under test, to check receipts against. */
  registryKeys(): Promise<RegistryKeyView[]>;
  close(): Promise<void>;
}

/** More than the reservation window and the commit window together. */
const PAST_EVERY_WINDOW = 60 * 60 + 60;

type Code = string;

/** The code a promise is refused with, or `'NO_ERROR'` when it was not. */
async function codeOf(promise: Promise<unknown>): Promise<Code> {
  try {
    await promise;
    return 'NO_ERROR';
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code !== 'string') throw err;
    return code;
  }
}

export function registryContract(describeTarget: () => Promise<ContractTarget>): void {
  describe('the registry contract', () => {
    let target: ContractTarget;
    let a: RegistryClient;
    let b: RegistryClient;
    // A name of this run alone: lower-case letters, digits and a hyphen, never `tmp-`, never 32 hex characters.
    const run = `ct${randomBytes(4).toString('hex')}`;
    const name = (tag: string) => `${run}-${tag}`;

    beforeAll(async () => {
      target = await describeTarget();
      a = target.client('a');
      b = target.client('b');
    });
    afterAll(() => target?.close());

    /** Reserve, confirm and commit as `client`; everything the three answered. */
    async function claim(client: RegistryClient, claimName: string, kind: 'user' | 'org' = 'user') {
      const { reservation } = await client.reserve(claimName);
      const confirmed = await client.confirm({ reservation, kind });
      const { receipt } = await client.commit(reservation);
      return { reservation, ...confirmed, receipt };
    }
    const stateOf = async (client: RegistryClient, checked: string) => {
      const [result] = await client.checkNames([checked]);
      return result && 'state' in result ? result.state : result;
    };
    const verify = async (receipt: string) => verifyReceipt(receipt, await target.registryKeys());

    it('reserve, confirm and commit give a receipt that verifyReceipt accepts, with the id confirm returned and holder a', async () => {
      const { id, receipt } = await claim(a, name('one'));
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      const claims = await verify(receipt);
      expect(claims).toMatchObject({ name: name('one'), kind: 'user', sub: id, holder: { server: 'a' } });
    }, 30_000);

    it('a second reserve of the name is NAME_TAKEN; check says taken while it is reserved and active after the commit', async () => {
      expect(await stateOf(b, name('two'))).toBe('free');
      const { reservation } = await a.reserve(name('two'));
      expect(await codeOf(b.reserve(name('two')))).toBe('NAME_TAKEN');
      expect(await codeOf(a.reserve(name('two')))).toBe('NAME_TAKEN');
      expect(await stateOf(b, name('two'))).toBe('taken');
      await a.confirm({ reservation, kind: 'user' });
      await a.commit(reservation);
      expect(await stateOf(b, name('two'))).toBe('active');
    }, 30_000);

    it('a repeated confirm returns the same id, a repeated commit the same receipt byte for byte, and a repeated confirm of another kind is BAD_REQUEST', async () => {
      const { reservation } = await a.reserve(name('repeat'));
      const first = await a.confirm({ reservation, kind: 'user' });
      const again = await a.confirm({ reservation, kind: 'user' });
      expect(first.id).toBeDefined();
      expect(again.id).toBe(first.id);
      expect(await codeOf(a.confirm({ reservation, kind: 'org' }))).toBe('BAD_REQUEST');
      const committed = await a.commit(reservation);
      expect((await a.commit(reservation)).receipt).toBe(committed.receipt);
    }, 30_000);

    it('release frees a reserved name and a pending one, and accepts a token it does not know', async () => {
      const reserved = await a.reserve(name('rel-reserved'));
      await a.release(reserved.reservation);
      expect(await stateOf(b, name('rel-reserved'))).toBe('free');
      expect((await b.reserve(name('rel-reserved'))).reservation).toBeTruthy();

      const pending = await a.reserve(name('rel-pending'));
      await a.confirm({ reservation: pending.reservation, kind: 'user' });
      await a.release(pending.reservation);
      expect(await stateOf(b, name('rel-pending'))).toBe('free');

      await expect(a.release(randomBytes(32).toString('base64url'))).resolves.toBeUndefined();
    }, 30_000);

    it('after 60 minutes an unconfirmed name is free; after the commit window a confirmed, uncommitted name is free and its commit is RESERVATION_NOT_FOUND', async () => {
      const unconfirmed = await a.reserve(name('lapse-unconfirmed'));
      const confirmed = await a.reserve(name('lapse-confirmed'));
      await a.confirm({ reservation: confirmed.reservation, kind: 'user' });
      await target.advance(PAST_EVERY_WINDOW);
      expect(await stateOf(b, name('lapse-unconfirmed'))).toBe('free');
      expect(await stateOf(b, name('lapse-confirmed'))).toBe('free');
      expect(await codeOf(a.commit(confirmed.reservation))).toBe('RESERVATION_NOT_FOUND');
      expect(await codeOf(a.confirm({ reservation: unconfirmed.reservation, kind: 'user' }))).toBe('RESERVATION_NOT_FOUND');
      // and the name can be taken again
      expect((await b.reserve(name('lapse-confirmed'))).reservation).toBeTruthy();
    }, 30_000);

    it('release after the commit changes nothing: the name stays active and a repeated commit still returns the receipt', async () => {
      const { reservation, receipt } = await claim(a, name('rel-final'));
      await a.release(reservation);
      expect(await stateOf(b, name('rel-final'))).toBe('active');
      expect((await a.commit(reservation)).receipt).toBe(receipt);
    }, 30_000);

    it('an organization claim returns no id, and its receipt has no sub', async () => {
      const claimed = await claim(a, name('org'), 'org');
      expect(claimed.id).toBeUndefined();
      const claims = await verify(claimed.receipt);
      expect(claims).toMatchObject({ name: name('org'), kind: 'org', holder: { server: 'a' } });
      expect(claims).not.toHaveProperty('sub');
    }, 30_000);

    it('a tmp- name and a reserved word are NAME_TAKEN, and an invalid name is NAME_INVALID', async () => {
      expect(await codeOf(a.reserve(`tmp-${run}`))).toBe('NAME_TAKEN');
      expect(await codeOf(a.reserve('ama'))).toBe('NAME_TAKEN');
      expect(await codeOf(a.reserve('Not A Valid Name!'))).toBe('NAME_INVALID');
      expect(await a.checkNames(['Not A Valid Name!'])).toEqual([{ name: 'Not A Valid Name!', error: { code: 'NAME_INVALID' } }]);
    }, 30_000);

    it('a rename keeps the id; the old name is then taken; b gets NOT_HOLDER; the old receipt is then RECEIPT_STALE', async () => {
      const old = await claim(a, name('old'));

      // b is not the holder of the old name
      const byB = await b.reserve(name('b-new'));
      expect(await codeOf(b.confirm({ reservation: byB.reservation, kind: 'user', previousReceipt: old.receipt }))).toBe('NOT_HOLDER');
      await b.release(byB.reservation);

      const next = await a.reserve(name('new'));
      const confirmed = await a.confirm({ reservation: next.reservation, kind: 'user', previousReceipt: old.receipt });
      expect(confirmed.id).toBe(old.id);
      const renamed = await a.commit(next.reservation);
      expect(await verify(renamed.receipt)).toMatchObject({ name: name('new'), kind: 'user', sub: old.id, holder: { server: 'a' } });
      expect(receiptHash(renamed.receipt)).not.toBe(receiptHash(old.receipt));
      expect(await stateOf(b, name('old'))).toBe('taken');
      expect(await stateOf(b, name('new'))).toBe('active');

      // the rename's confirm, repeated after its commit, still returns the same id
      expect((await a.confirm({ reservation: next.reservation, kind: 'user', previousReceipt: old.receipt })).id).toBe(old.id);

      // the old receipt no longer stands for anything
      const third = await a.reserve(name('third'));
      expect(await codeOf(a.confirm({ reservation: third.reservation, kind: 'user', previousReceipt: old.receipt }))).toBe('RECEIPT_STALE');
      await a.release(third.reservation);
    }, 30_000);

    it('suspend by a: changes shows one suspended, suspended(prefix) lists the id, unsuspend shows lifted; b without the permission gets NOT_PERMITTED', async () => {
      const { id } = await claim(a, name('suspend'));
      const before = (await a.changes()).last;

      expect(await a.suspend(id!)).toEqual({ state: 'suspended' });
      const suspended = await a.changes(before);
      expect(suspended.changes).toEqual([{ seq: expect.any(Number), id, change: 'suspended' }]);
      expect(suspended.last).toBe(suspended.changes![0]!.seq);
      // the empty prefix is valid: it is the only one while the registry holds fewer than 16,000 identities
      expect((await a.suspended('')).ids).toContain(id);

      // a prefix longer than the registry accepts: PREFIX_TOO_LONG, from the registry (the client refuses only more than 8)
      const { prefixLength } = await a.info();
      if (prefixLength < 8) expect(await codeOf(a.suspended('0'.repeat(prefixLength + 1)))).toBe('PREFIX_TOO_LONG');

      expect(await codeOf(b.suspend(id!))).toBe('NOT_PERMITTED');

      expect(await a.unsuspend(id!)).toEqual({ state: 'active' });
      const lifted = await a.changes(suspended.last);
      expect(lifted.changes).toEqual([{ seq: expect.any(Number), id, change: 'lifted' }]);
      expect((await a.suspended('')).ids).not.toContain(id);
    }, 30_000);

    it('changes() without since returns only last', async () => {
      const answer = await a.changes();
      expect(Object.keys(answer)).toEqual(['last']);
      expect(Number.isInteger(answer.last)).toBe(true);
    }, 30_000);

    it('directory() returns both servers with keys and the registry\'s keys; with its ETag it returns notModified', async () => {
      const first = await a.directory();
      if (first.notModified) throw new Error('a first read cannot be notModified');
      const ids = first.directory.servers.map((s) => s.id);
      expect(ids).toEqual(expect.arrayContaining(['a', 'b']));
      for (const server of first.directory.servers.filter((s) => s.id === 'a' || s.id === 'b')) {
        expect(server.keys.some((k) => k.state === 'active')).toBe(true);
      }
      expect(first.directory.registryKeys.length).toBeGreaterThan(0);
      expect(first.etag).toMatch(/^"/);
      expect(await a.directory(first.etag)).toEqual({ notModified: true });
    }, 30_000);

    it('addKey, then a client using the new key works; retireKey of the last active key is LAST_ACTIVE_KEY', async () => {
      const added = await generateServerKeyPair();
      const { kid } = await b.addKey(added.publicJwk);
      expect(kid).toBe(added.kid);

      const withNewKey = target.client('b', { kid: added.kid, privateJwk: added.privateJwk });
      expect((await withNewKey.directory()).notModified).toBe(false);

      // retire the new key with the old one; then the old one is the last active key
      await expect(b.retireKey(added.kid)).resolves.toBeUndefined();
      const own = (await b.directory());
      if (own.notModified) throw new Error('a first read cannot be notModified');
      const activeKeys = own.directory.servers.find((s) => s.id === 'b')!.keys.filter((k) => k.state === 'active');
      expect(activeKeys).toHaveLength(1);
      expect(await codeOf(b.retireKey(activeKeys[0]!.kid))).toBe('LAST_ACTIVE_KEY');
    }, 30_000);

    // R9c, gate condition 2: the rules changed since the issue was drafted, each as far as a client can see it.

    it('the daily claim limit counts at the reserve: a reserve that is released still counts, a refused reserve does not, and CLAIM_LIMIT_REACHED carries Retry-After', async () => {
      const c = target.client('c'); // its limit is 2 a day
      expect(await codeOf(c.reserve('tmp-refused'))).toBe('NAME_TAKEN'); // a refusal is not a claim
      const first = await c.reserve(name('limit-1'));
      await c.release(first.reservation); // given back to the name, not to the day's count
      await c.reserve(name('limit-2'));
      const err = await c.reserve(name('limit-3')).then(() => undefined, (e: unknown) => e as { code?: string; retryAfter?: number });
      expect(err?.code).toBe('CLAIM_LIMIT_REACHED');
      expect(err?.retryAfter).toBe(3600);
      // the limit is checked before the name is looked at
      expect(await codeOf(c.reserve('tmp-refused'))).toBe('CLAIM_LIMIT_REACHED');
      // and it is this server's own: b is not held up
      expect((await b.reserve(name('limit-b'))).reservation).toBeTruthy();
    }, 30_000);

    it('a server may lift without can_suspend: b\'s unsuspend answers the state, lifts nothing of a\'s, and an unknown id is IDENTITY_UNKNOWN', async () => {
      const { id } = await claim(a, name('lift'));
      expect(await a.suspend(id!)).toEqual({ state: 'suspended' });
      expect(await b.unsuspend(id!)).toEqual({ state: 'suspended' }); // b has set no suspension of its own
      expect((await a.suspended('')).ids).toContain(id);
      expect(await a.unsuspend(id!)).toEqual({ state: 'active' });
      expect(await b.unsuspend(id!)).toEqual({ state: 'active' });
      expect(await codeOf(b.unsuspend('0'.repeat(32)))).toBe('IDENTITY_UNKNOWN');
    }, 30_000);

    it('a server may add five keys in a day, counting its first, and the sixth is RATE_LIMITED', async () => {
      // Never more than two active: add a key with the one in use, then retire the one before it with the new one.
      let client = target.client('d');
      let current: string | undefined;
      const first = await client.directory();
      if (first.notModified) throw new Error('a first read cannot be notModified');
      current = first.directory.servers.find((s) => s.id === 'd')!.keys.find((k) => k.state === 'active')!.kid;
      for (let n = 0; n < 4; n++) {
        const next = await generateServerKeyPair();
        await client.addKey(next.publicJwk);
        client = target.client('d', { kid: next.kid, privateJwk: next.privateJwk });
        await client.retireKey(current);
        current = next.kid;
      }
      // its own key and four added: five in the day
      expect(await codeOf(client.addKey((await generateServerKeyPair()).publicJwk))).toBe('RATE_LIMITED');
      // the refused call made no key: five are listed for d, one of them active
      const dir = await client.directory();
      if (dir.notModified) throw new Error('a first read cannot be notModified');
      const own = dir.directory.servers.find((s) => s.id === 'd')!.keys;
      expect(own).toHaveLength(5);
      expect(own.filter((k) => k.state === 'active')).toHaveLength(1);
    }, 30_000);

    it('outside a rehome the route answers REHOME_CLOSED (R15), whatever the body holds', async () => {
      expect(await codeOf(a.rehome({ receipt: 'a.b.c', hops: ['d.e.f'], storedAt: new Date().toISOString() }))).toBe('REHOME_CLOSED');
    }, 30_000);

    it('outside a reissue the route answers REISSUE_CLOSED (R14a), whatever the body holds', async () => {
      expect(await codeOf(a.reissue({ done: true }))).toBe('REISSUE_CLOSED');
      expect(await codeOf(a.reissue({ held: [], gone: [name('nothing')] }))).toBe('REISSUE_CLOSED');
    }, 30_000);
  });
}
