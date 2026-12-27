import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RegistryClientError, stepOf, verifyChange, verifyLink } from './index.js';
import type { ChangeVector, LinkVector, Vector } from '../scripts/make-vectors.js';

const DIR = new URL('../vectors/', import.meta.url);
const load = (kind: 'link' | 'change'): Vector[] =>
  readdirSync(new URL(`${kind}/`, DIR))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(new URL(`${kind}/${f}`, DIR), 'utf8')) as Vector);

const LINKS = load('link') as LinkVector[];
const CHANGES = load('change') as ChangeVector[];

/** What the package's vectors must hold (issue #12, item 7), without the `bind` ones that wait for QAIK. */
const REQUIRED = [
  'good-one-hop', 'good-three-hops', 'good-eight-hops',
  'bad-1-bad-signature', 'bad-2-other-audience', 'bad-3-receipt-reissue-only-key', 'bad-4-nine-hops', 'bad-5-hop-other-sub', 'bad-6-chain-through-revoked-server', 'bad-7-id-blocked',
  'bad-stale-directory-61-seconds',
  'bad-1-retired-key', 'bad-1-revoked-key', 'bad-1-suspended-issuer',
  'good-through-suspended', 'bad-6-chain-through-revoked-server', 'bad-6-chain-through-unknown-server',
  'good-old-hop-retired-key', 'bad-5-hop-revoked-key', 'bad-5-hop-other-sub', 'bad-5-hop-other-receipt-hash',
  'bad-4-aud-iss-gap', 'bad-4-nine-hops',
  'bad-2-other-audience', 'bad-2-expired', 'bad-2-from-the-future', 'bad-2-lifetime-301', 'bad-2-jti-seen',
  'bad-1-hop-as-link', 'bad-1-link-signed-es256', 'bad-3-receipt-signed-eddsa', 'bad-3-receipt-org',
  'good-directory-60-seconds-old', 'good-iat-59-seconds-ahead',
  'change-good-suspended', 'change-good-noop', 'change-bad-wrong-typ', 'change-bad-signed-eddsa', 'change-bad-revoked-key', 'change-bad-reissue-only-key', 'change-bad-unknown-kid',
  'change-noop-at-cursor', 'change-bad-high-s', 'bad-5-middle-hop-other-sub', 'bad-5-middle-hop-other-receipt-hash', 'bad-5-middle-hop-bad-signature', 'bad-5-middle-hop-revoked-key', 'bad-5-last-hop-other-sub', 'good-bind-google', 'good-bind-github', 'good-bind-apple', 'bad-7-id-blocked-and-bad-bind', 'bad-8-missing-bind', 'bad-8-two-entries', 'bad-8-unknown-method', 'bad-8-digest-too-short', 'bad-8-extra-member', 'bad-8-team-on-google', 'bad-8-apple-no-team', 'bad-8-digest-too-long', 'bad-8-team-too-long', 'bad-8-apple-empty-team', 'bad-8-apple-other-team', 'bad-8-apple-not-accepted', 'bad-8-method-not-accepted', 'bad-5-last-hop-other-receipt-hash', 'bad-5-last-hop-bad-signature', 'bad-5-last-hop-revoked-key', 'change-noop-plus-one-cursor', 'change-bad-non-canonical-signature', 'bad-1-non-canonical-signature', 'bad-4-last-hop-other-audience', 'bad-4-hop-non-canonical-signature', 'bad-5-all-hops-other-receipt-hash', 'good-chain-repeats-a-server',
  'change-seq-below-cursor', 'change-seq-at-cursor', 'change-seq-plus-one-cursor', 'change-seq-above-cursor',
];

const codeOf = async (run: Promise<unknown>): Promise<unknown> => {
  try {
    await run;
    return 'ok';
  } catch (e) {
    if (!(e instanceof RegistryClientError)) throw e;
    return { code: e.code, ...(e.check !== undefined ? { check: e.check } : {}), ...(e.unknownKid ? { unknownKid: true } : {}) };
  }
};

describe('every vector gives its expected result', () => {
  it.each(LINKS.map((v) => [v.name, v] as const))('link: %s', async (_name, v) => {
    const calls = { claim: 0, blocked: 0 };
    const got = await codeOf(
      verifyLink(v.token, {
        self: v.self,
        registry: v.registry,
        accepts: v.accepts,
        directory: v.directory,
        directoryFetchedAt: new Date(v.directoryFetchedAt),
        now: new Date(v.now),
        claimJti: async () => (calls.claim++, !v.jtiSeen),
        fetchBlocked: async () => (calls.blocked++, v.blocked ?? []),
      }),
    );
    expect(got).toEqual(v.expect);
  });

  it.each(CHANGES.map((v) => [v.name, v] as const))('change: %s', async (_name, v) => {
    const got = await codeOf(verifyChange(v.token, v.registryKeys, { issuer: v.registry }));
    expect(got).toEqual(v.expect);
    if (v.step !== undefined) {
      const change = await verifyChange(v.token, v.registryKeys, { issuer: v.registry });
      expect(stepOf(change, v.cursor!)).toBe(v.step);
    }
  });
});

describe('the vector list is complete', () => {
  it('every vector the issue names exists, and each file has the name of its file', () => {
    const names = new Set([...LINKS, ...CHANGES].map((v) => v.name));
    for (const n of REQUIRED) expect(names.has(n), n).toBe(true);
    const list = JSON.parse(readFileSync(new URL('list.json', DIR), 'utf8')) as Array<{ name: string }>;
    expect(list.map((e) => e.name).sort()).toEqual([...names].sort());
  });

  it('each of checks 1 to 7 has a vector that fails at it, and the stale copy has its own', () => {
    const checks = new Set(LINKS.map((v) => (typeof v.expect === 'object' && v.expect.check) || 0));
    for (const c of [1, 2, 3, 4, 5, 6, 7, 8]) expect(checks.has(c), `check ${c}`).toBe(true);
    expect(LINKS.some((v) => typeof v.expect === 'object' && v.expect.code === 'COPIES_STALE')).toBe(true);
  });
});
