/**
 * Test material for the vectors and the package's tests: builds the directory, receipts and tokens from `vectors/keys.json`.
 * The keys in that file are PUBLIC TEST MATERIAL, made for the vectors and published with them: never use them anywhere else.
 */
import { readFileSync } from 'node:fs';
import { CompactSign, importJWK, type JWK } from 'jose';
import type { Directory } from '../src/index.js';

export interface KeyEntry {
  kid: string;
  publicJwk: JWK;
  privateJwk: JWK;
}
export interface KeysFile {
  _comment: string;
  registry: Record<'current' | 'verify_only' | 'reissue_only' | 'revoked', KeyEntry>;
  /** Per server: its keys by the name of the state they take in the directory ('active', 'retired', 'revoked'). */
  servers: Record<string, Record<string, KeyEntry>>;
}

export const KEYS_URL = new URL('../vectors/keys.json', import.meta.url);
export const loadKeys = (): KeysFile => JSON.parse(readFileSync(KEYS_URL, 'utf8')) as KeysFile;

/** The server states of the vectors: `u` is in no directory at all (an unknown server). */
export const SERVER_STATES: Record<string, 'joined' | 'suspended' | 'revoked' | undefined> = {
  a: 'joined', b: 'joined', c: 'joined', d: 'joined', s: 'suspended', r: 'revoked', u: undefined,
};
const KEY_STATES = ['active', 'retired', 'revoked'] as const;

export function directoryOf(keys: KeysFile): Directory {
  const servers: Directory['servers'] = [];
  for (const id of Object.keys(SERVER_STATES).sort()) {
    const state = SERVER_STATES[id];
    if (state === undefined) continue;
    const mine = keys.servers[id]!;
    servers.push({
      id,
      url: `https://${id}.example`,
      state,
      handlePrefix: `tmp-${id}x-`,
      keys: KEY_STATES.filter((k) => mine[k]).map((k) => ({ kid: mine[k]!.kid, publicJwk: mine[k]!.publicJwk as never, state: k })).sort((x, y) => (x.kid < y.kid ? -1 : 1)),
    });
  }
  const registryKeys = (Object.entries(keys.registry) as Array<[Directory['registryKeys'][number]['state'], KeyEntry]>)
    .map(([state, k]) => ({ kid: k.kid, publicJwk: k.publicJwk as never, state }))
    .sort((x, y) => (x.kid < y.kid ? -1 : 1));
  return { servers, registryKeys };
}

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** Signs `payload` as a compact JWS with `key` and `alg`; an ES256 signature gets its low S, as the registry's own do. */
export async function sign(key: KeyEntry, alg: 'EdDSA' | 'ES256', header: Record<string, unknown>, payload: unknown): Promise<string> {
  const priv = await importJWK(key.privateJwk, alg);
  const token = await new CompactSign(new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload)))
    .setProtectedHeader({ alg, kid: key.kid, ...header })
    .sign(priv);
  if (alg !== 'ES256') return token;
  const [h, p, sig] = token.split('.');
  const bytes = Buffer.from(sig!, 'base64url');
  const s = BigInt(`0x${bytes.subarray(32).toString('hex')}`);
  if (s <= N / 2n) return token;
  return `${h}.${p}.${Buffer.concat([bytes.subarray(0, 32), Buffer.from((N - s).toString(16).padStart(64, '0'), 'hex')]).toString('base64url')}`;
}

// --- what the package's own tests build on top of the vector keys ---------------------------------------------------------

export const TEST_REGISTRY = 'https://registry.example';
export const TEST_SUB = '0123456789abcdef0123456789abcdef';
export const TEST_NOW = new Date('2026-12-27T12:00:00Z');

/** A receipt for `TEST_SUB` held by server `a`, under the registry's current key. */
export async function testReceipt(keys: KeysFile, over: Record<string, unknown> = {}): Promise<string> {
  return sign(keys.registry.current, 'ES256', { typ: 'amalit-receipt+jwt' }, { v: 1, iss: TEST_REGISTRY, name: 'holger', kind: 'user', sub: TEST_SUB, holder: { server: 'a', kid: keys.servers.a!.active!.kid }, ...over });
}
export const privateKeyOf = async (key: KeyEntry): Promise<import('node:crypto').webcrypto.CryptoKey> => (await importJWK(key.privateJwk, 'EdDSA')) as import('node:crypto').webcrypto.CryptoKey;

/** What a verifying server in the tests accepts: Google, GitHub and email, and Apple for one developer team. */
export const TEST_ACCEPTS = { google: true, github: true, email: true, appleTeam: 'TEAM123456' } as const;
/** The proof the person picked at the issuing server, in the tests: an email address that must never appear in a token. */
export const TEST_PROOF = { m: 'email', value: 'canary-person@example.test' } as const;

/** A `bind` claim of the right shape, for tests that build a link by hand and are not about check 8. */
export const TEST_BIND_SHAPE = { m: 'google', d: 'x'.repeat(43) } as const;
