/**
 * Builds the published test vectors into `vectors/link/*.json` and `vectors/change/*.json` from the fixed PUBLIC test keys in
 * `vectors/keys.json`, and the list `vectors/list.json`. `--check` builds them in memory and compares NAMES and EXPECTED RESULTS with
 * the committed files, not token bytes: ES256 signatures and `jti`s differ on every run, so the committed files are the reference.
 *
 *   pnpm --filter @amalit/registry-client exec tsx scripts/make-vectors.ts          # write
 *   pnpm --filter @amalit/registry-client exec tsx scripts/make-vectors.ts --check  # compare
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { bindDigest, buildLink, receiptHash, TYP, type Directory } from '../src/index.js';
import { directoryOf, loadKeys, sign, TEST_ACCEPTS, TEST_PROOF, type KeyEntry, type KeysFile } from './kit.js';
import { importJWK } from 'jose';

export type Expect = 'ok' | { code: string; check?: number; unknownKid?: boolean };
export interface LinkVector {
  name: string;
  kind: 'link';
  description: string;
  token: string;
  directory: Directory;
  directoryFetchedAt: string;
  now: string;
  self: string;
  registry: string;
  /** What the verifying server accepts as proof (check 8). */
  accepts: { google: boolean; github: boolean; email: boolean; appleTeam?: string };
  /** The ids the prefix query answers. Absent: none. */
  blocked?: string[];
  /** True: `claimJti` answers false (this `jti` was seen before). */
  jtiSeen?: boolean;
  expect: Expect;
}
export interface ChangeVector {
  name: string;
  kind: 'change';
  description: string;
  token: string;
  registryKeys: Directory['registryKeys'];
  registry: string;
  /** The last change the server applied; with `step`, what `seqStep` says for the token's `seq`. */
  cursor?: number;
  step?: 'skip' | 'apply' | 'gap';
  expect: Expect;
}
export type Vector = LinkVector | ChangeVector;

export const VECTORS_URL = new URL('../vectors/', import.meta.url);
export const NOW = new Date('2026-12-27T12:00:00Z');
const NOW_S = NOW.getTime() / 1000;
const REGISTRY = 'https://registry.example';
const SELF = 'c';
const SUB = '0123456789abcdef0123456789abcdef';
const OTHER_SUB = 'fedcba9876543210fedcba9876543210';

const hex = (n: number): string => randomBytes(n).toString('base64url');

export async function buildVectors(): Promise<Vector[]> {
  const keys: KeysFile = loadKeys();
  const directory = directoryOf(keys);
  const reg = keys.registry;
  const srv = (id: string, state: string = 'active'): KeyEntry => keys.servers[id]![state]!;
  const fetched = new Date(NOW.getTime() - 5_000).toISOString();

  // --- tokens -------------------------------------------------------------------------------------------------------------
  const receipt = async (over: Record<string, unknown> = {}, key: KeyEntry = reg.current, alg: 'ES256' | 'EdDSA' = 'ES256', header: Record<string, unknown> = {}): Promise<string> => {
    const payload = { v: 1, iss: REGISTRY, name: 'holger', kind: 'user', sub: SUB, holder: { server: 'a', kid: srv('a').kid }, ...over };
    return sign(key, alg, { typ: TYP.receipt, ...header }, payload);
  };
  const hop = async (o: { iss: string; aud: string; rc: string; sub?: string; rcpt?: string; key?: KeyEntry; typ?: string }): Promise<string> =>
    sign(o.key ?? srv(o.iss), 'EdDSA', { typ: o.typ ?? TYP.hop }, { v: 1, iss: o.iss, aud: o.aud, sub: o.sub ?? SUB, rcpt: o.rcpt ?? receiptHash(o.rc), iat: NOW_S - 30 });
  const link = async (o: { rc: string; hops: string[]; iss?: string; aud?: string; iat?: number; exp?: number; key?: KeyEntry; typ?: string; alg?: 'EdDSA' | 'ES256'; jti?: string; bind?: unknown; noBind?: boolean }): Promise<string> => {
    const iat = o.iat ?? NOW_S - 5;
    const jti = o.jti ?? hex(16);
    const bind = o.bind ?? { m: TEST_PROOF.m, d: bindDigest({ jti, m: TEST_PROOF.m, value: TEST_PROOF.value }) };
    const payload = { v: 1, iss: o.iss ?? 'a', aud: o.aud ?? SELF, iat, exp: o.exp ?? iat + 300, jti, receipt: o.rc, hops: o.hops, ...(o.noBind ? {} : { bind }) };
    return sign(o.key ?? srv(o.iss ?? 'a'), o.alg ?? 'EdDSA', { typ: o.typ ?? TYP.link }, payload);
  };
  /** A chain of servers `s0 -> s1 -> ... -> sn`: one hop for each step, and a link issued by the last but one to `SELF`. */
  const chain = async (path: string[], rc: string): Promise<string[]> => {
    const hops: string[] = [];
    for (let i = 0; i + 1 < path.length; i++) hops.push(await hop({ iss: path[i]!, aud: path[i + 1]!, rc }));
    return hops;
  };

  const out: Vector[] = [];
  const base = { kind: 'link' as const, directory, directoryFetchedAt: fetched, now: NOW.toISOString(), self: SELF, registry: REGISTRY, accepts: TEST_ACCEPTS as LinkVector['accepts'] };
  const ok = async (name: string, description: string, token: string, extra: Partial<LinkVector> = {}): Promise<void> => {
    out.push({ name, description, token, expect: 'ok', ...base, ...extra });
  };
  const bad = (name: string, check: number | 'COPIES_STALE', description: string, token: string, extra: Partial<LinkVector> = {}): void => {
    out.push({ name, description, token, expect: check === 'COPIES_STALE' ? { code: 'COPIES_STALE' } : { code: 'LINK_INVALID', check }, ...base, ...extra });
  };

  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  /** The same 64 signature bytes in a second form: the last base64url character carries two unused bits, set here. */
  const nonCanonical = (t: string): string => {
    const p = t.split('.');
    const seg = p[2]!;
    p[2] = seg.slice(0, -1) + B64[B64.indexOf(seg.slice(-1)) + 1];
    return p.join('.');
  };

  const rc = await receipt();

  // --- good links ---------------------------------------------------------------------------------------------------------
  const buildGood = async (path: string[], proof?: { m: string; value: string; team?: string }): Promise<string> => {
    const issuer = path[path.length - 1]!;
    const earlier = await chain(path, rc);
    return (await buildLink({ issuer, kid: srv(issuer).kid, privateKey: (await importJWK(srv(issuer).privateJwk, 'EdDSA')) as import('node:crypto').webcrypto.CryptoKey, audience: SELF, receipt: rc, earlierHops: earlier, proof: (proof ?? TEST_PROOF) as never, now: new Date(NOW.getTime() - 5_000) })).token;
  };
  await ok('good-one-hop', 'One hop: the holder `a` issues the link to this server `c`.', await buildGood(['a']));
  await ok('good-three-hops', 'Three hops, a to b to d to c; `d` issues the link.', await buildGood(['a', 'b', 'd']));
  await ok('good-eight-hops', 'The most hops: eight. The token is longer than a receipt may be and under the link cap.', await buildGood(['a', 'b', 'd', 'a', 'b', 'd', 'a', 'b']));
  await ok('good-chain-repeats-a-server', 'A chain that names one server twice (a, b, a): nothing in the plan forbids it, and every hop is checked. Pinned so a change is deliberate.', await buildGood(['a', 'b', 'a']));
  await ok('good-through-suspended', 'A chain through a `suspended` server `s`, issued by a `joined` one: accepted.', await buildGood(['a', 's', 'b']));
  {
    const hops = [await hop({ iss: 'a', aud: 'b', rc, key: srv('a', 'retired') })];
    await ok('good-old-hop-retired-key', 'A hop signed with a `retired` key of its issuer: a retired key still verifies what it signed.', await link({ rc, hops: [...hops, await hop({ iss: 'b', aud: SELF, rc })], iss: 'b' }));
  }
  await ok('good-iat-59-seconds-ahead', 'A link whose `iat` is 59 seconds ahead of this server: inside the 60-second skew on `iat`.', await link({ rc, hops: await chain(['a', SELF], rc), iat: NOW_S + 59 }));
  await ok('good-directory-60-seconds-old', 'A directory copy exactly 60 seconds old passes.', await buildGood(['a']), { directoryFetchedAt: new Date(NOW.getTime() - 60_000).toISOString() });

  // --- check 1: the signature and the issuer ------------------------------------------------------------------------------
  const oneHop = await chain(['a', SELF], rc);
  const goodToken = await link({ rc, hops: oneHop });
  const flip = (t: string): string => {
    const p = t.split('.');
    const seg = p[2]!;
    p[2] = (seg[0] === 'A' ? 'B' : 'A') + seg.slice(1);
    return p.join('.');
  };
  bad('bad-1-bad-signature', 1, 'A signature that does not verify.', flip(goodToken));
  bad('bad-1-non-canonical-signature', 1, 'A link whose signature segment is the same 64 bytes in a second base64url form (an unused bit set): one token, one form.', nonCanonical(goodToken));
  bad('bad-1-unknown-kid', 1, 'A `kid` that is in no key of the issuer.', await link({ rc, hops: oneHop, key: { ...srv('a'), kid: srv('b').kid } as KeyEntry }));
  bad('bad-1-retired-key', 1, 'A link signed by a `retired` key of its issuer: a retired key signs nothing new.', await link({ rc, hops: oneHop, key: srv('a', 'retired') }));
  bad('bad-1-revoked-key', 1, 'A link signed by a `revoked` key of its issuer.', await link({ rc, hops: oneHop, key: srv('a', 'revoked') }));
  bad('bad-1-suspended-issuer', 1, 'A link issued by a `suspended` server: only a `joined` one may issue.', await link({ rc: await receipt({ holder: { server: 's', kid: srv('s').kid } }), hops: [], iss: 's' }));
  bad('bad-1-revoked-issuer', 1, 'A link issued by a `revoked` server.', await link({ rc, hops: [], iss: 'r' }));
  bad('bad-1-unknown-issuer', 1, 'A link issued by a server that is not in the directory.', await link({ rc, hops: [], iss: 'u' }));
  bad('bad-1-hop-as-link', 1, 'A hop passed off as a link: its `typ` is `amalit-hop+jwt`.', oneHop[0]!);
  bad('bad-1-wrong-typ', 1, 'A link with the `typ` of a change.', await link({ rc, hops: oneHop, typ: TYP.change }));
  bad('bad-1-link-signed-es256', 1, 'A link signed ES256: a link is EdDSA only.', await link({ rc, hops: oneHop, key: reg.current, alg: 'ES256' }));
  bad('bad-1-oversize', 1, 'A token longer than the link cap: refused before anything else is read.', await link({ rc, hops: Array.from({ length: 60 }, () => oneHop[0]!) }));

  // --- check 2: this server, its time, once -------------------------------------------------------------------------------
  bad('bad-2-other-audience', 2, 'A link for another server.', await link({ rc, hops: await chain(['a', 'd'], rc), aud: 'd' }));
  bad('bad-2-expired', 2, 'A link whose `exp` has passed.', await link({ rc, hops: oneHop, iat: NOW_S - 400, exp: NOW_S - 100 }));
  bad('bad-2-from-the-future', 2, 'A link whose `iat` is 61 seconds ahead: beyond the 60-second skew.', await link({ rc, hops: oneHop, iat: NOW_S + 61 }));
  bad('bad-2-lifetime-301', 2, 'A correctly signed link with `exp = iat + 301`: a link lives 300 seconds at most.', await link({ rc, hops: oneHop, iat: NOW_S - 5, exp: NOW_S - 5 + 301 }));
  bad('bad-2-exp-not-after-iat', 2, 'A link whose `exp` equals its `iat`, both a few seconds ahead: not expired and inside the skew, yet a life of zero.', await link({ rc, hops: oneHop, iat: NOW_S + 3, exp: NOW_S + 3 }));
  bad('bad-2-jti-seen', 2, 'A link whose `jti` was seen before (`claimJti` answers false).', goodToken, { jtiSeen: true });
  out.push({ name: 'bad-stale-directory-61-seconds', description: 'A directory copy 61 seconds old: `COPIES_STALE`, before any check.', token: goodToken, expect: { code: 'COPIES_STALE' }, ...base, directoryFetchedAt: new Date(NOW.getTime() - 61_000).toISOString() });

  // --- check 3: the receipt -----------------------------------------------------------------------------------------------
  const withReceipt = async (r: string, iss = 'a'): Promise<string> => link({ rc: r, hops: await chain([iss, SELF], r), iss });
  bad('bad-3-receipt-reissue-only-key', 3, 'A receipt under a `reissue_only` registry key.', await withReceipt(await receipt({}, reg.reissue_only)));
  bad('bad-3-receipt-revoked-key', 3, 'A receipt under a `revoked` registry key.', await withReceipt(await receipt({}, reg.revoked)));
  bad('bad-3-receipt-org', 3, 'A receipt of kind `org`: only a user links.', await withReceipt(await sign(reg.current, 'ES256', { typ: TYP.receipt }, { v: 1, iss: REGISTRY, name: 'acme', kind: 'org', holder: { server: 'a', kid: srv('a').kid } })));
  bad('bad-3-receipt-signed-eddsa', 3, 'A receipt signed EdDSA: a receipt is ES256 only.', await withReceipt(await receipt({}, srv('a'), 'EdDSA')));
  bad('bad-3-receipt-other-registry', 3, 'A receipt whose `iss` is not this registry.', await withReceipt(await receipt({ iss: 'https://other.example' })));
  bad('bad-3-receipt-wrong-typ', 3, 'A receipt with the `typ` of a change.', await withReceipt(await receipt({}, reg.current, 'ES256', { typ: TYP.change })));

  // --- check 4: the shape of the chain ------------------------------------------------------------------------------------
  const nine = await chain(['a', 'b', 'd', 'a', 'b', 'd', 'a', 'b', 'd', SELF], rc);
  bad('bad-4-nine-hops', 4, 'Nine hops: at most eight.', await link({ rc, hops: nine, iss: 'd' }));
  bad('bad-4-no-hops', 4, 'No hop at all.', await link({ rc, hops: [] }));
  bad('bad-4-first-issuer-not-holder', 4, 'The first hop is not from the receipt\'s `holder.server`.', await link({ rc, hops: await chain(['b', SELF], rc), iss: 'b' }));
  bad('bad-4-aud-iss-gap', 4, 'A hop\'s `aud` is not the next hop\'s `iss`.', await link({ rc, hops: [await hop({ iss: 'a', aud: 'b', rc }), await hop({ iss: 'd', aud: SELF, rc })], iss: 'd' }));
  bad('bad-4-last-hop-not-the-links', 4, 'The last hop is not the link\'s own: its `iss` is another server.', await link({ rc, hops: await chain(['a', 'b'], rc).then(async (h) => [...h, await hop({ iss: 'b', aud: SELF, rc })]), iss: 'd' }));
  bad('bad-4-last-hop-other-audience', 4, 'The last hop has the link\'s issuer but names another server as its `aud`.', await link({ rc, hops: await chain(['a', 'd'], rc) }));
  bad('bad-4-hop-non-canonical-signature', 4, 'A hop whose signature segment is in a second base64url form.', await link({ rc, hops: [nonCanonical(oneHop[0]!)] }));
  bad('bad-4-hop-not-a-hop', 4, 'A hop that is not a hop (it is a link).', await link({ rc, hops: [goodToken] }));

  // --- check 5: each hop ---------------------------------------------------------------------------------------------------
  const lk = async (hops: string[], iss = 'b'): Promise<string> => link({ rc, hops, iss });
  bad('bad-5-hop-other-sub', 5, 'A hop that names another identity.', await lk([await hop({ iss: 'a', aud: 'b', rc, sub: OTHER_SUB }), await hop({ iss: 'b', aud: SELF, rc })]));
  bad('bad-5-hop-other-receipt-hash', 5, 'A hop that names another receipt (`rcpt`).', await lk([await hop({ iss: 'a', aud: 'b', rc, rcpt: receiptHash(await receipt({ name: 'another' })) }), await hop({ iss: 'b', aud: SELF, rc })]));
  bad('bad-5-hop-revoked-key', 5, 'An old hop signed with a `revoked` key: a revoked key verifies nothing.', await lk([await hop({ iss: 'a', aud: 'b', rc, key: srv('a', 'revoked') }), await hop({ iss: 'b', aud: SELF, rc })]));
  const other = receiptHash(await receipt({ name: 'another' }));
  bad('bad-5-all-hops-other-receipt-hash', 5, 'Every hop names another receipt of the same person than the one the link carries.', await lk([await hop({ iss: 'a', aud: 'b', rc, rcpt: other }), await hop({ iss: 'b', aud: SELF, rc, rcpt: other })]));
  // Check 5 is for EVERY hop: the same faults in the middle hop (and the last) of a three hop chain, so a check of the first hop alone fails.
  const mid = async (middle: string): Promise<string> => link({ rc, iss: 'd', hops: [await hop({ iss: 'a', aud: 'b', rc }), middle, await hop({ iss: 'd', aud: SELF, rc })] });
  bad('bad-5-middle-hop-other-sub', 5, 'The middle hop of three names another identity.', await mid(await hop({ iss: 'b', aud: 'd', rc, sub: OTHER_SUB })));
  bad('bad-5-middle-hop-other-receipt-hash', 5, 'The middle hop of three names another receipt.', await mid(await hop({ iss: 'b', aud: 'd', rc, rcpt: other })));
  bad('bad-5-middle-hop-bad-signature', 5, 'The middle hop of three has a signature that does not verify.', await mid(flip(await hop({ iss: 'b', aud: 'd', rc }))));
  bad('bad-5-middle-hop-revoked-key', 5, 'The middle hop of three is signed with a `revoked` key.', await mid(await hop({ iss: 'b', aud: 'd', rc, key: srv('b', 'revoked') })));
  const lastOf = async (last: string): Promise<string> => link({ rc, iss: 'd', hops: [await hop({ iss: 'a', aud: 'b', rc }), await hop({ iss: 'b', aud: 'd', rc }), last] });
  bad('bad-5-last-hop-other-receipt-hash', 5, 'The last hop (the link issuer\'s own) names another receipt.', await lastOf(await hop({ iss: 'd', aud: SELF, rc, rcpt: other })));
  bad('bad-5-last-hop-bad-signature', 5, 'The last hop has a signature that does not verify.', await lastOf(flip(await hop({ iss: 'd', aud: SELF, rc }))));
  bad('bad-5-last-hop-revoked-key', 5, 'The last hop is signed with a `revoked` key of the link issuer.', await lastOf(await hop({ iss: 'd', aud: SELF, rc, key: srv('d', 'revoked') })));
  bad('bad-5-last-hop-other-sub', 5, 'The last hop (the link issuer\'s own) names another identity.', await link({ rc, iss: 'd', hops: [await hop({ iss: 'a', aud: 'b', rc }), await hop({ iss: 'b', aud: 'd', rc }), await hop({ iss: 'd', aud: SELF, rc, sub: OTHER_SUB })] }));
  bad('bad-5-hop-bad-signature', 5, 'A hop whose signature does not verify.', await lk([flip(await hop({ iss: 'a', aud: 'b', rc })), await hop({ iss: 'b', aud: SELF, rc })]));
  bad('bad-5-hop-key-of-another-server', 5, 'A hop from `a` signed with a key that belongs to `d`: the key is looked up under the hop\'s own issuer.', await lk([await hop({ iss: 'a', aud: 'b', rc, key: srv('d') }), await hop({ iss: 'b', aud: SELF, rc })]));

  // --- check 6: the servers of the chain, now --------------------------------------------------------------------------------
  bad('bad-6-chain-through-revoked-server', 6, 'A chain through a `revoked` server (its hop\'s key is still `active`).', await lk(await chain(['a', 'r', 'b', SELF], rc)));
  bad('bad-6-chain-through-unknown-server', 6, 'A chain through a server that is not in the directory.', await lk(await chain(['a', 'u', 'b', SELF], rc)));

  // --- check 7: the prefix query ---------------------------------------------------------------------------------------------
  bad('bad-7-id-blocked-and-bad-bind', 7, 'A blocked id and a bad `bind`: check 7 comes first (the prefix query is made before check 8).', await link({ rc, hops: oneHop, bind: { m: 'twitter', d: 'x'.repeat(43) } }), { blocked: [SUB] });

  // --- check 8: bind is one entry, of a kind this server accepts ----------------------------------------------------------------
  const D = 'x'.repeat(43);
  await ok('good-bind-google', 'The picked proof is `google`.', await buildGood(['a'], { m: 'google', value: '1234567890' }));
  await ok('good-bind-github', 'The picked proof is `github`.', await buildGood(['a'], { m: 'github', value: '12345' }));
  await ok('good-bind-apple', 'The picked proof is `apple`, with the team this server accepts (`TEAM123456`).', await buildGood(['a'], { m: 'apple', value: 'apple-sub-1', team: 'TEAM123456' }));
  bad('bad-8-missing-bind', 8, 'A link with no `bind` at all.', await link({ rc, hops: oneHop, noBind: true }));
  bad('bad-8-two-entries', 8, '`bind` holds two entries: one proof only.', await link({ rc, hops: oneHop, bind: [{ m: 'google', d: D }, { m: 'github', d: D }] }));
  bad('bad-8-unknown-method', 8, '`bind.m` is not one of google, github, apple, email.', await link({ rc, hops: oneHop, bind: { m: 'twitter', d: D } }));
  bad('bad-8-digest-too-short', 8, '`bind.d` is not 43 base64url characters.', await link({ rc, hops: oneHop, bind: { m: 'google', d: 'x'.repeat(42) } }));
  bad('bad-8-extra-member', 8, '`bind` has a member besides m, d and team.', await link({ rc, hops: oneHop, bind: { m: 'google', d: D, extra: 1 } }));
  bad('bad-8-team-on-google', 8, '`bind.team` on a method other than apple.', await link({ rc, hops: oneHop, bind: { m: 'google', d: D, team: 'TEAM123456' } }));
  bad('bad-8-digest-too-long', 8, '`bind.d` is 44 base64url characters: exactly 43 only.', await link({ rc, hops: oneHop, bind: { m: 'google', d: 'x'.repeat(44) } }));
  bad('bad-8-team-too-long', 8, '`bind.team` is 65 characters: at most 64.', await link({ rc, hops: oneHop, bind: { m: 'apple', d: D, team: 'T'.repeat(65) } }));
  bad('bad-8-apple-empty-team', 8, '`apple` with an empty team.', await link({ rc, hops: oneHop, bind: { m: 'apple', d: D, team: '' } }));
  bad('bad-8-apple-no-team', 8, '`apple` without a team.', await link({ rc, hops: oneHop, bind: { m: 'apple', d: D } }));
  bad('bad-8-apple-other-team', 8, '`apple` with another developer team than this server accepts.', await link({ rc, hops: oneHop, bind: { m: 'apple', d: D, team: 'OTHERTEAM1' } }));
  bad('bad-8-apple-not-accepted', 8, '`apple`, but this server accepts no Apple team.', await buildGood(['a'], { m: 'apple', value: 'apple-sub-1', team: 'TEAM123456' }), { accepts: { google: true, github: true, email: true } });
  bad('bad-8-method-not-accepted', 8, 'The link\'s `email` proof, but this server does not accept `email`.', goodToken, { accepts: { google: true, github: true, email: false, appleTeam: 'TEAM123456' } });

  bad('bad-7-id-blocked', 7, 'The id is in the answer of the prefix query.', goodToken, { blocked: [SUB, OTHER_SUB] });

  // --- changes --------------------------------------------------------------------------------------------------------------
  const change = async (payload: Record<string, unknown>, o: { key?: KeyEntry; alg?: 'ES256' | 'EdDSA'; typ?: string } = {}): Promise<string> =>
    sign(o.key ?? reg.current, o.alg ?? 'ES256', { typ: o.typ ?? TYP.change }, { v: 1, iss: REGISTRY, seq: 4711, id: SUB, change: 'suspended', ...payload });
  const cbase = { kind: 'change' as const, registryKeys: directory.registryKeys, registry: REGISTRY };
  const cok = async (name: string, description: string, token: string, extra: Partial<ChangeVector> = {}): Promise<void> => {
    out.push({ name, description, token, expect: 'ok', ...cbase, ...extra });
  };
  const cbad = (name: string, description: string, token: string, extra: Partial<ChangeVector> = {}, unknownKid = false): void => {
    out.push({ name, description, token, expect: unknownKid ? { code: 'CHANGE_INVALID', unknownKid: true } : { code: 'CHANGE_INVALID' }, ...cbase, ...extra });
  };
  await cok('change-good-suspended', 'A good change: an identity suspended.', await change({}));
  await cok('change-good-lifted', 'A good change: a suspension lifted.', await change({ change: 'lifted' }));
  await cok('change-good-noop', 'The no-op kind: it names no identity and has no `id`.', await change({ change: 'noop', seq: 4711, id: undefined }));
  await cok('change-good-verify-only-key', 'A change under a `verify_only` registry key.', await change({}, { key: reg.verify_only }));
  cbad('change-bad-wrong-typ', 'A change with the `typ` of a receipt.', await change({}, { typ: TYP.receipt }));
  cbad('change-bad-signed-eddsa', 'A change signed EdDSA: a change is ES256 only.', await change({}, { key: srv('a'), alg: 'EdDSA' }));
  cbad('change-bad-revoked-key', 'A change under a `revoked` registry key.', await change({}, { key: reg.revoked }));
  cbad('change-bad-reissue-only-key', 'A change under a `reissue_only` registry key.', await change({}, { key: reg.reissue_only }));
  const highS = (t: string): string => {
    const p = t.split('.');
    const sig = Buffer.from(p[2]!, 'base64url');
    const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    const s2 = N - BigInt('0x' + sig.subarray(32).toString('hex'));
    p[2] = Buffer.concat([sig.subarray(0, 32), Buffer.from(s2.toString(16).padStart(64, '0'), 'hex')]).toString('base64url');
    return p.join('.');
  };
  cbad('change-bad-high-s', 'The same change with the other form of its signature (S replaced by n - S): one token, one spelling.', highS(await change({})));
  cbad('change-bad-non-canonical-signature', 'A change whose signature segment is in a second base64url form.', nonCanonical(await change({})));
  cbad('change-bad-unknown-kid', 'A change whose `kid` is in no key at all: `unknownKid`, so a server fetches the directory once and tries again.', await change({}, { key: { ...reg.current, kid: srv('a').kid } as KeyEntry }), {}, true);
  cbad('change-bad-extra-claim', 'A change with a claim it does not have.', await change({ reason: 'x' }));
  cbad('change-bad-other-issuer', 'A change whose `iss` is not this registry.', await change({ iss: 'https://other.example' }));
  cbad('change-bad-unknown-change-kind', 'A change of a kind that does not exist.', await change({ change: 'deleted' }));
  for (const [name, seq, step] of [['below', 3, 'skip'], ['at', 4, 'skip'], ['plus-one', 5, 'apply'], ['above', 6, 'gap']] as const) {
    await cok(`change-seq-${name}-cursor`, `\`seqStep\`: a change numbered ${seq} when the cursor is 4 is \`${step}\`.`, await change({ seq }), { cursor: 4, step });
  }
  for (const [name, seq, step] of [['at', 4, 'skip'], ['plus-one', 5, 'gap']] as const) {
    await cok(`change-noop-${name}-cursor`, `\`seqStep\` for a no-op numbered ${seq} with the cursor at 4 is \`${step}\`: a no-op carries the feed's last number, is never applied and never moves the cursor.`, await change({ change: 'noop', seq, id: undefined }), { cursor: 4, step });
  }
  return out;
}

const dirOf = (v: Vector): string => (v.kind === 'link' ? 'link' : 'change');
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const write = async (): Promise<void> => {
  const vectors = await buildVectors();
  for (const d of ['link', 'change']) {
    mkdirSync(new URL(`${d}/`, VECTORS_URL), { recursive: true });
    for (const f of readdirSync(new URL(`${d}/`, VECTORS_URL))) rmSync(new URL(`${d}/${f}`, VECTORS_URL));
  }
  for (const v of vectors) writeFileSync(new URL(`${dirOf(v)}/${v.name}.json`, VECTORS_URL), `${JSON.stringify(v, null, 2)}\n`);
  writeFileSync(new URL('list.json', VECTORS_URL), `${JSON.stringify(vectors.map((v) => ({ name: v.name, kind: v.kind, expect: v.expect, ...('step' in v && v.step ? { step: v.step } : {}) })), null, 2)}\n`);
  console.log(`wrote ${vectors.length} vectors`);
};

const check = async (): Promise<void> => {
  const vectors = await buildVectors();
  const want = vectors.map((v) => ({ name: v.name, kind: v.kind, expect: v.expect, ...('step' in v && v.step ? { step: v.step } : {}) }));
  const have = JSON.parse(readFileSync(new URL('list.json', VECTORS_URL), 'utf8')) as unknown[];
  let bad = !same(want, have);
  for (const v of vectors) {
    let file: Vector | undefined;
    try {
      file = JSON.parse(readFileSync(new URL(`${dirOf(v)}/${v.name}.json`, VECTORS_URL), 'utf8')) as Vector;
    } catch {
      bad = true;
      console.error(`missing file for ${v.name}`);
      continue;
    }
    if (file.name !== v.name || !same(file.expect, v.expect) || !same(file.kind === 'link' ? file.directory : file.registryKeys, v.kind === 'link' ? v.directory : v.registryKeys)) {
      bad = true;
      console.error(`${v.name}: name, expected result or directory differs from the file`);
    }
  }
  for (const d of ['link', 'change']) {
    for (const f of readdirSync(new URL(`${d}/`, VECTORS_URL))) {
      if (!vectors.some((v) => v.name === f.replace(/\.json$/, '') && dirOf(v) === d)) {
        bad = true;
        console.error(`file without a vector: ${d}/${f}`);
      }
    }
  }
  if (bad) {
    console.error('vectors differ from the committed files: run scripts/make-vectors.ts and commit the result');
    process.exit(1);
  }
  console.log(`ok: ${vectors.length} vectors match the committed files`);
};

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await (process.argv.includes('--check') ? check() : write());
}
