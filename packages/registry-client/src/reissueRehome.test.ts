/**
 * amalit-registry#149 (registry-client 0.1.3): the reissue and rehome calls against a recording `fetch`. Each test is for a condition of the gate:
 * every code is a typed result, an unknown answer is never a success, a `held` REISSUE_CLOSED differs from RECEIPT_INVALID, no receipt in an
 * error, and the 0.1.2 surface still stands.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import * as pkg from './index.js';
import { RegistryClient } from './client.js';
import { RegistryClientError } from './errors.js';
import { generateServerKeyPair } from './request.js';
import { isRehomeCallCode, isReissueCallCode, REHOME_CALL_CODES, REISSUE_CALL_CODES } from './reissueCodes.js';

const RECEIPT = 'SECRETHEAD.SECRETBODY.SECRETSIG';
let pair: Awaited<ReturnType<typeof generateServerKeyPair>>;
beforeAll(async () => {
  pair = await generateServerKeyPair();
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const clientAnswering = (answer: () => Response) =>
  new RegistryClient({ registryUrl: 'https://registry.example', serverId: 'eu', key: { kid: pair.kid, privateJwk: pair.privateJwk }, fetch: (async () => answer()) as typeof fetch, timeoutMs: 2000 });
const errorOf = async (p: Promise<unknown>): Promise<RegistryClientError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(e).toBeInstanceOf(RegistryClientError);
  return e as RegistryClientError;
};
const rehomeInput = { receipt: RECEIPT, hops: ['h.o.p'], storedAt: '2026-12-31T00:00:00Z' };

describe('a whole call refused keeps the registry\'s code', () => {
  it.each(REISSUE_CALL_CODES.filter((c) => c !== 'BAD_REQUEST'))('reissue: %s', async (code) => {
    const e = await errorOf(clientAnswering(() => json(code === 'RATE_LIMITED' ? 429 : 409, { error: { code } })).reissue({ done: true }));
    expect(e.code).toBe(code);
    expect(isReissueCallCode(e.code)).toBe(true);
  });
  it.each(REHOME_CALL_CODES.filter((c) => c !== 'BAD_REQUEST'))('rehome: %s', async (code) => {
    const e = await errorOf(clientAnswering(() => json(code === 'RATE_LIMITED' ? 429 : 409, { error: { code } })).rehome(rehomeInput));
    expect(e.code).toBe(code);
    expect(isRehomeCallCode(e.code)).toBe(true);
  });
  it('a code the client does not list is still a rejection with that code, never a success', async () => {
    const e = await errorOf(clientAnswering(() => json(409, { error: { code: 'SOMETHING_NEW' } })).reissue({ done: true }));
    expect(e.code).toBe('SOMETHING_NEW');
    expect(isReissueCallCode(e.code)).toBe(false);
  });
});

describe('an answer the client does not know is never read as success', () => {
  it('a held item with an unknown status or an unknown refusal code rejects the whole answer', async () => {
    for (const item of [{ status: 'approved' }, { status: 'refused', code: 'SOMETHING_NEW' }, { status: 'noted', receipt: RECEIPT }]) {
      const e = await errorOf(clientAnswering(() => json(200, { held: [item], done: false })).reissue({ held: [RECEIPT] }));
      expect(e.code).toBe('REGISTRY_UNAVAILABLE');
    }
  });
  it('a linked item with an unknown status rejects the answer', async () => {
    const e = await errorOf(clientAnswering(() => json(200, { linked: [{ status: 'maybe' }], done: false })).reissue({ linked: [RECEIPT] }));
    expect(e.code).toBe('REGISTRY_UNAVAILABLE');
  });
  it('a rehome answer with an unknown status, or an issued one without a receipt, rejects', async () => {
    for (const body of [{ status: 'approved' }, { status: 'issued' }, {}]) {
      expect((await errorOf(clientAnswering(() => json(200, body)).rehome(rehomeInput))).code).toBe('REGISTRY_UNAVAILABLE');
    }
  });
});

describe('typed answers', () => {
  it('a held REISSUE_CLOSED is a refusal the caller tells from RECEIPT_INVALID', async () => {
    const answer = await clientAnswering(() => json(200, { held: [{ status: 'refused', code: 'REISSUE_CLOSED' }, { status: 'refused', code: 'RECEIPT_INVALID' }, { status: 'issued', receipt: 'n.e.w' }], done: true })).reissue({ held: ['a', 'b', 'c'] });
    expect(answer.held).toEqual([{ status: 'refused', code: 'REISSUE_CLOSED' }, { status: 'refused', code: 'RECEIPT_INVALID' }, { status: 'issued', receipt: 'n.e.w' }]);
  });
  it('rehome answers noted, review, refused and issued', async () => {
    for (const body of [{ status: 'noted' }, { status: 'review' }, { status: 'refused' }, { status: 'issued', receipt: 'n.e.w' }]) {
      expect(await clientAnswering(() => json(200, body)).rehome(rehomeInput)).toEqual(body);
    }
  });
  it('rehome refuses a bad call before any request: no hops, nine hops, a non-string', async () => {
    const c = clientAnswering(() => { throw new Error('no request expected'); });
    for (const bad of [{ ...rehomeInput, hops: [] }, { ...rehomeInput, hops: Array.from({ length: 9 }, () => 'h') }, { ...rehomeInput, hops: [1 as never] }]) {
      expect((await errorOf(c.rehome(bad))).code).toBe('BAD_REQUEST');
    }
  });
});

describe('no receipt in an error', () => {
  it('a refusal whose body echoes the receipt, and a transport failure, carry only a code', async () => {
    const echo = await errorOf(clientAnswering(() => json(409, { error: { code: 'RECEIPT_STALE', detail: RECEIPT } })).rehome(rehomeInput));
    const down = await errorOf(new RegistryClient({ registryUrl: 'https://registry.example', serverId: 'eu', key: { kid: pair.kid, privateJwk: pair.privateJwk }, fetch: (async () => { throw new Error(RECEIPT); }) as typeof fetch, timeoutMs: 2000 }).reissue({ held: [RECEIPT] }));
    for (const e of [echo, down]) {
      expect(e.message).toBe(e.code);
      expect(JSON.stringify({ ...e, message: e.message, stack: String(e.stack).split('\n')[0] })).not.toContain('SECRET');
    }
  });
});

describe('the 0.1.2 surface still stands (0.1.3 is additive)', () => {
  const EXPORTS012 = ['TYP', 'RegistryClientError', 'MAX_PREFIX_LENGTH', 'RegistryClient', 'receiptHash', 'verifyReceipt', 'bodyHash', 'generateServerKeyPair', 'REQUEST_LIFETIME_SECONDS', 'signRequest', 'bindDigest', 'matchesBind', 'buildHop', 'buildLink', 'LINK_LIFETIME_SECONDS', 'MAX_HOPS', 'COPY_MAX_AGE_SECONDS', 'IAT_SKEW_SECONDS', 'verifyChain', 'verifyLink', 'seqStep', 'stepOf', 'verifyChange', 'BIND_METHODS', 'bindClaimSchema', 'MAX_TEAM', 'changeClaimsSchema', 'hopClaimsSchema', 'linkClaimsSchema', 'receiptClaimsSchema'];
  const METHODS012 = ['info', 'checkNames', 'reserve', 'confirm', 'commit', 'release', 'suspend', 'unsuspend', 'changes', 'suspended', 'directory', 'addKey', 'retireKey'];
  it.each(EXPORTS012)('export %s is still there', (name) => {
    expect(pkg).toHaveProperty(name);
  });
  it('every 0.1.2 method of RegistryClient is still there, and a 0.1.2 call still works', async () => {
    for (const m of METHODS012) expect(typeof (RegistryClient.prototype as unknown as Record<string, unknown>)[m]).toBe('function');
    const c = clientAnswering(() => json(200, { results: [{ name: 'free-name', state: 'free' }] }));
    expect(await c.checkNames(['free-name'])).toEqual([{ name: 'free-name', state: 'free' }]);
  });
});
