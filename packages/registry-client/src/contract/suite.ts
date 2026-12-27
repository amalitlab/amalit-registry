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
   * A client for a joined server. At least `a` and `b` exist, and `a` has `can_suspend`. With `key`, a client that signs with that
   * key instead of the server's own (the case that adds a key).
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
  });
}
