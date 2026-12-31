/**
 * `RegistryClient` (R9b, amalit-registry#16; plan B2 and B8): one typed HTTP client for the registry, for a joined server.
 *
 * What it promises, and what each rule is for:
 *  - **Signed once, sent as signed.** The body is serialized once into a string; `signRequest` hashes exactly that string and
 *    `fetch` sends exactly that string. The path is signed as it goes on the wire, query included.
 *  - **A retry is a new request.** Every call, a repeat of a failed one included, makes its own token (a new single-use id). The
 *    client never retries itself: when and how often is the server's work.
 *  - **Fail closed.** Every failure of the transport is the one code `REGISTRY_UNAVAILABLE`: a rejected `fetch`, a timeout, a
 *    status of 500 or above, the code `INTERNAL`, a status or a body that is not the one expected. A server that cannot reach the
 *    registry has one thing to test for.
 *  - **No redirect.** Every call is made with `redirect: 'error'`. A 307 or 308 would send the body again, a name or a receipt,
 *    to an address the server never chose; it is `REGISTRY_UNAVAILABLE`.
 *  - **Names, ids and prefixes travel in bodies** (B2), never in a path or a query. `since` is the only query parameter.
 *  - **Nothing is kept or said** (U4, U5). The client logs nothing and keeps no history of its calls. An error holds a code, never
 *    a name, an id, a receipt or a token: its message is its code.
 *
 * The registry's own refusals keep their code (`NAME_TAKEN`, `NOT_HOLDER`, ...). A 429 puts the seconds of `Retry-After` in
 * `retryAfter`. A caller's own mistake that the client can see before it calls (a prefix that is not lower-case hex or is longer
 * than 8 characters, a `since` that is not a whole number, an entity tag that is not a strong one) is refused before any call.
 */
import { createPrivateKey, type JsonWebKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { Directory } from './directory.js';
import { RegistryClientError } from './errors.js';
import { signRequest } from './request.js';
import { KID, SERVER_ID } from './schemas.js';

export interface RegistryClientOptions {
  /** For example `https://registry.amalit.ai`: the registry's address as it names itself, with no trailing slash and no path. */
  registryUrl: string;
  serverId: string;
  key: { kid: string; privateJwk: JsonWebKey };
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** The whole call, the answer's body included. Default 5000. */
  timeoutMs?: number;
  /** `http` addresses are refused unless this is true. For development and tests only; a joined server uses `https`. */
  allowInsecureHttp?: boolean;
}

export type NameCheck = { name: string; state: 'free' | 'active' | 'taken' } | { name: string; error: { code: 'NAME_INVALID' } };
export interface RegistryInfo { name: string; version: string; apiVersions: string[]; prefixLength: number; promise: string }
export interface FeedChange { seq: number; id: string; change: 'suspended' | 'lifted' }
/** The answer of the rehome route (R15): the note's state, or the new receipt once the operator approved the name. */
export type RehomeAnswer = { status: 'noted' | 'review' | 'refused' } | { status: 'issued'; receipt: string };
export interface RehomeInput { receipt: string; hops: string[]; storedAt: string }
/**
 * One `held` receipt's answer on the reissue route. Presenting (R14a): `noted`, or `refused` with the reason. Judged (R14b): `issued` with the
 * new receipt; `review` (the operator reviews the name); `refused` without a code (the operator refused it); or `refused` with a code.
 * `REISSUE_CLOSED` as an item's code is a good receipt refused only by the run's phase, never a bad one: keep it. It comes after `done`
 * for a receipt under the exposed or an older key (send an exposed-key one again after the judging, to get its new receipt), and after the
 * judging for one under the new or an older valid key (nothing to replace).
 */
export type ReissueHeldResult =
  | { status: 'noted' }
  | { status: 'refused'; code: 'RECEIPT_INVALID' | 'NOT_HOLDER' | 'RECEIPT_STALE' | 'REISSUE_CLOSED' }
  | { status: 'issued'; receipt: string }
  | { status: 'review' }
  | { status: 'refused' };
/**
 * One `linked` receipt's answer (R14b): `matches` (the holder's receipt is reissued: keep the account), `pending` (the holder's case is open:
 * ask again later), `review` (the registry found a mismatch: hold the account), then `keep` or `refuse` once the operator decided. `invalid`
 * is a receipt that is not under the old key, and is never the operator's `refuse`.
 */
export type ReissueLinkedResult = { status: 'matches' | 'pending' | 'review' | 'keep' | 'refuse' } | { status: 'invalid'; code: 'RECEIPT_INVALID' };
export interface ReissueInput { held?: string[]; gone?: string[]; orphaned?: string[]; done?: boolean; linked?: string[]; linkedDone?: boolean }
export interface ReissueAnswer { held?: ReissueHeldResult[]; linked?: ReissueLinkedResult[]; done: boolean; linkedDone?: boolean }
export type DirectoryAnswer = { notModified: true } | { notModified: false; directory: Directory; etag: string };

/** The longest id prefix a server may ask about: far under a whole id (32), and far over any prefix the registry accepts. */
export const MAX_PREFIX_LENGTH = 8;
const DEFAULT_TIMEOUT_MS = 5000;
const ID = /^[0-9a-f]{32}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** A strong entity tag: what `sendWithEtag` of the registry writes. A weak one, or one with a control character, is refused. */
const STRONG_ETAG = /^"[\x21\x23-\x7e]{0,128}"$/;
const MAX_SINCE = 999_999_999_999_999;

const unavailable = () => new RegistryClientError('REGISTRY_UNAVAILABLE');

const jwk = z.object({ kty: z.string(), crv: z.string(), x: z.string(), y: z.string().optional() });
const infoSchema = z.object({ name: z.string(), version: z.string(), apiVersions: z.array(z.string()), prefixLength: z.number().int().min(0), promise: z.string() });
const checkSchema = z.object({
  results: z.array(z.union([
    z.object({ name: z.string(), state: z.enum(['free', 'active', 'taken']) }),
    z.object({ name: z.string(), error: z.object({ code: z.literal('NAME_INVALID') }) }),
  ])),
});
const reserveSchema = z.object({ reservation: z.string().min(1), expiresAt: z.string().min(1) });
const confirmSchema = z.object({ id: z.string().regex(ID).optional(), commitBy: z.string().min(1) });
const commitSchema = z.object({ receipt: z.string().min(1) });
const reissueSchema = z.object({
  held: z.array(z.union([
    z.object({ status: z.literal('noted') }).strict(),
    z.object({ status: z.literal('refused'), code: z.enum(['RECEIPT_INVALID', 'NOT_HOLDER', 'RECEIPT_STALE', 'REISSUE_CLOSED']) }).strict(),
    z.object({ status: z.literal('issued'), receipt: z.string().min(1) }).strict(),
    z.object({ status: z.literal('review') }).strict(),
    z.object({ status: z.literal('refused') }).strict(),
  ])).optional(),
  linked: z.array(z.union([
    z.object({ status: z.enum(['matches', 'pending', 'review', 'keep', 'refuse']) }).strict(),
    z.object({ status: z.literal('invalid'), code: z.literal('RECEIPT_INVALID') }).strict(),
  ])).optional(),
  done: z.boolean(),
  linkedDone: z.boolean().optional(),
}).strict();
const rehomeSchema = z.union([
  z.object({ status: z.enum(['noted', 'review', 'refused']) }).strict(),
  z.object({ status: z.literal('issued'), receipt: z.string().min(1) }).strict(),
]);
const stateSchema = z.object({ state: z.string().min(1) });
const changesSchema = z.object({
  changes: z.array(z.object({ seq: z.number().int().min(1), id: z.string().regex(ID), change: z.enum(['suspended', 'lifted']) })).optional(),
  last: z.number().int().min(0),
});
const suspendedSchema = z.object({ ids: z.array(z.string().regex(ID)) });
const keySchema = z.object({ kid: z.string().regex(KID) });
const directorySchema = z.object({
  servers: z.array(z.object({
    id: z.string(), url: z.string(), state: z.enum(['joined', 'suspended', 'revoked']), handlePrefix: z.string(),
    keys: z.array(z.object({ kid: z.string(), publicJwk: jwk, state: z.enum(['active', 'retired', 'revoked']) })),
  })),
  registryKeys: z.array(z.object({ kid: z.string(), publicJwk: jwk, state: z.enum(['current', 'verify_only', 'reissue_only', 'revoked']) })),
});

interface Spec {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  signed?: boolean;
  headers?: Record<string, string>;
  cache?: 'no-cache';
}
interface Raw { status: number; text: string; headers: Headers }

export class RegistryClient {
  private readonly registryUrl: string;
  private readonly serverId: string;
  private readonly kid: string;
  private readonly privateKey: KeyObject;
  private readonly fetchOption: typeof fetch | undefined;
  private readonly timeoutMs: number;

  constructor(options: RegistryClientOptions) {
    this.registryUrl = checkAddress(options.registryUrl, options.allowInsecureHttp === true);
    if (typeof options.serverId !== 'string' || !SERVER_ID.test(options.serverId)) throw new RegistryClientError('SERVER_ID_INVALID');
    if (typeof options.key?.kid !== 'string' || !KID.test(options.key.kid)) throw new RegistryClientError('KEY_INVALID');
    this.serverId = options.serverId;
    this.kid = options.key.kid;
    this.privateKey = privateKeyOf(options.key.privateJwk);
    this.fetchOption = options.fetch;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new RegistryClientError('TIMEOUT_INVALID');
    this.timeoutMs = timeoutMs;
  }

  /** `GET /v1/info`, unsigned. */
  info(): Promise<RegistryInfo> {
    return this.json({ method: 'GET', path: '/v1/info', signed: false }, infoSchema);
  }

  /** `POST /v1/names/check`: one answer per name, in the order asked. */
  async checkNames(names: string[]): Promise<NameCheck[]> {
    return (await this.json({ method: 'POST', path: '/v1/names/check', body: { names } }, checkSchema)).results;
  }

  reserve(name: string): Promise<{ reservation: string; expiresAt: string }> {
    return this.json({ method: 'POST', path: '/v1/names/reserve', body: { name } }, reserveSchema);
  }

  async confirm(input: { reservation: string; kind: 'user' | 'org'; previousReceipt?: string }): Promise<{ id?: string; commitBy: string }> {
    const body = { reservation: input.reservation, kind: input.kind, ...(input.previousReceipt === undefined ? {} : { previousReceipt: input.previousReceipt }) };
    const answer = await this.json({ method: 'POST', path: '/v1/names/confirm', body }, confirmSchema);
    return { ...(answer.id === undefined ? {} : { id: answer.id }), commitBy: answer.commitBy };
  }

  commit(reservation: string): Promise<{ receipt: string }> {
    return this.json({ method: 'POST', path: '/v1/names/commit', body: { reservation } }, commitSchema);
  }

  /**
   * `POST /v1/receipts/reissue`: during a reissue of the registry's key. While presenting (R14a): `held` are receipts this server holds as
   * holder (up to 100), `gone` the names of accounts it held and deleted, `orphaned` names of receipts it stores whose holder is `revoked`,
   * then `done`; each `held` receipt is answered `noted` or `refused` with a code, and nothing is issued. Once judged (R14b): `held` again,
   * each clean one answered with a new receipt under the new key (`issued`); `linked`, the old-key receipts it stores for accounts it
   * received by link (up to 100), each answered as {@link ReissueLinkedResult}; and `linkedDone` once none of its answers is `pending`.
   * Outside a reissue the registry answers `REISSUE_CLOSED`; past the cap of `gone` and `orphaned` notes, `REISSUE_NOTE_LIMIT`: a server
   * that gets this code does NOT send `done`; it tells its operator and presents the rest later, once the operator has raised the
   * registry's cap. Once judged, the registry answers the same code when this server's `linked` mismatches pass the cap (amalit-registry#144):
   * the server does not send `linkedDone` and tells its operator. A `linked` receipt for a name that is no longer `active` is `invalid`. Lists over 100 are refused here, before any call.
   */
  async reissue(input: ReissueInput): Promise<ReissueAnswer> {
    for (const list of [input.held, input.gone, input.orphaned, input.linked]) {
      if (list !== undefined && (!Array.isArray(list) || list.length > 100 || list.some((v) => typeof v !== 'string'))) throw new RegistryClientError('BAD_REQUEST');
    }
    for (const flag of [input.done, input.linkedDone]) if (flag !== undefined && typeof flag !== 'boolean') throw new RegistryClientError('BAD_REQUEST');
    const body = {
      ...(input.held === undefined ? {} : { held: input.held }),
      ...(input.gone === undefined ? {} : { gone: input.gone }),
      ...(input.orphaned === undefined ? {} : { orphaned: input.orphaned }),
      ...(input.done === undefined ? {} : { done: input.done }),
      ...(input.linked === undefined ? {} : { linked: input.linked }),
      ...(input.linkedDone === undefined ? {} : { linkedDone: input.linkedDone }),
    };
    const a = await this.json({ method: 'POST', path: '/v1/receipts/reissue', body }, reissueSchema);
    return {
      ...(a.held === undefined ? {} : { held: a.held }),
      ...(a.linked === undefined ? {} : { linked: a.linked }),
      done: a.done,
      ...(a.linkedDone === undefined ? {} : { linkedDone: a.linkedDone }),
    };
  }

  /**
   * `POST /v1/receipts/rehome` (R15): during a rehome of a revoked server's people, this server presents the old receipt, the chain of hops it
   * stored (1 to 8) and the ISO time it stored them. The answer is `noted` (waiting for the operator), `review` (the name came from two servers),
   * `refused`, or `issued` with the NEW receipt (same name and id, this server the holder) once the operator approved. Call again after the
   * decision. Outside a rehome the registry answers `REHOME_CLOSED`; a chain it does not accept, `RECEIPT_INVALID`; a name no longer active,
   * `RECEIPT_STALE`. Never log the receipt or the hops.
   */
  async rehome(input: RehomeInput): Promise<RehomeAnswer> {
    if (typeof input.receipt !== 'string' || !Array.isArray(input.hops) || input.hops.length < 1 || input.hops.length > 8 || input.hops.some((h) => typeof h !== 'string') || typeof input.storedAt !== 'string') {
      throw new RegistryClientError('BAD_REQUEST');
    }
    return this.json({ method: 'POST', path: '/v1/receipts/rehome', body: { receipt: input.receipt, hops: input.hops, storedAt: input.storedAt } }, rehomeSchema);
  }

  /** `POST /v1/names/release`: 204, also for a token that matches no reservation. */
  release(reservation: string): Promise<void> {
    return this.empty({ method: 'POST', path: '/v1/names/release', body: { reservation } });
  }

  suspend(id: string): Promise<{ state: string }> {
    return this.json({ method: 'POST', path: '/v1/identities/suspend', body: { id } }, stateSchema);
  }

  unsuspend(id: string): Promise<{ state: string }> {
    return this.json({ method: 'POST', path: '/v1/identities/unsuspend', body: { id } }, stateSchema);
  }

  /** `GET /v1/identities/changes`: without `since` only `last`; with it the changes after it. `since` is a whole number from 0. */
  async changes(since?: number): Promise<{ changes?: FeedChange[]; last: number }> {
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0 || since > MAX_SINCE)) throw new RegistryClientError('BAD_REQUEST');
    const answer = await this.json({ method: 'GET', path: since === undefined ? '/v1/identities/changes' : `/v1/identities/changes?since=${since}` }, changesSchema);
    return { ...(answer.changes === undefined ? {} : { changes: answer.changes }), last: answer.last };
  }

  /**
   * `POST /v1/identities/suspended`: the ids under a prefix that are not active. The prefix is lower-case hex; the empty prefix is
   * valid (it is the only one the registry accepts while it holds fewer than 16,000 identities). More than
   * {@link MAX_PREFIX_LENGTH} characters is refused here, before any call: the registry's own refusal comes after it has seen the
   * prefix beside the server, and a server never asks about one id.
   */
  async suspended(prefix: string): Promise<{ ids: string[] }> {
    if (typeof prefix !== 'string' || !/^[0-9a-f]*$/.test(prefix)) throw new RegistryClientError('BAD_REQUEST');
    if (prefix.length > MAX_PREFIX_LENGTH) throw new RegistryClientError('PREFIX_TOO_LONG');
    return this.json({ method: 'POST', path: '/v1/identities/suspended', body: { prefix } }, suspendedSchema);
  }

  /** `GET /v1/directory`. With the ETag of the copy a server holds, a 304 is `{ notModified: true }`. */
  async directory(etag?: string): Promise<DirectoryAnswer> {
    if (etag !== undefined && (typeof etag !== 'string' || !STRONG_ETAG.test(etag))) throw new RegistryClientError('BAD_REQUEST');
    const raw = await this.exchange({
      method: 'GET', path: '/v1/directory',
      // With a hand-set If-None-Match, `fetch` adds `Cache-Control: no-cache` and Express then answers 200; mode `no-cache` sends only max-age=0.
      ...(etag === undefined ? {} : { headers: { 'if-none-match': etag }, cache: 'no-cache' as const }),
    });
    if (raw.status === 304 && etag !== undefined) return { notModified: true };
    if (raw.status !== 200) throw refusal(raw);
    const tag = raw.headers.get('etag');
    const parsed = directorySchema.safeParse(parseJson(raw.text));
    if (!parsed.success || tag === null || !STRONG_ETAG.test(tag)) throw unavailable();
    return { notModified: false, directory: parsed.data as Directory, etag: tag };
  }

  addKey(publicJwk: JsonWebKey): Promise<{ kid: string }> {
    return this.json({ method: 'POST', path: '/v1/server/keys', body: { publicJwk } }, keySchema);
  }

  /** `POST /v1/server/keys/retire`: 204. */
  retireKey(kid: string): Promise<void> {
    return this.empty({ method: 'POST', path: '/v1/server/keys/retire', body: { kid } });
  }

  private async json<T>(spec: Spec, schema: z.ZodType<T>): Promise<T> {
    const raw = await this.exchange(spec);
    if (raw.status !== 200) throw refusal(raw);
    const parsed = schema.safeParse(parseJson(raw.text));
    if (!parsed.success) throw unavailable();
    return parsed.data;
  }

  private async empty(spec: Spec): Promise<void> {
    const raw = await this.exchange(spec);
    if (raw.status !== 204) throw refusal(raw);
  }

  /** One call: serialize once, sign those bytes, send those bytes, read the whole answer within the timeout. */
  private async exchange(spec: Spec): Promise<Raw> {
    const payload = spec.body === undefined ? undefined : JSON.stringify(spec.body);
    const headers: Record<string, string> = { accept: 'application/json', ...spec.headers };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    if (spec.signed !== false) {
      try {
        const token = await signRequest({
          serverId: this.serverId, kid: this.kid, privateKey: this.privateKey, registryUrl: this.registryUrl,
          method: spec.method, path: spec.path, ...(payload === undefined ? {} : { body: payload }),
        });
        headers.authorization = `Amalit-Server ${token}`;
      } catch {
        throw new RegistryClientError('SIGNING_FAILED');
      }
    }
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      const doFetch = this.fetchOption ?? globalThis.fetch;
      // `cache` is a member of the web `RequestInit`, not of the one these types describe.
      const init = {
        method: spec.method, headers, redirect: 'error', signal,
        ...(payload === undefined ? {} : { body: payload }),
        ...(spec.cache === undefined ? {} : { cache: spec.cache }),
      } as RequestInit;
      const res = await within(signal, doFetch(`${this.registryUrl}${spec.path}`, init));
      return { status: res.status, text: await within(signal, res.text()), headers: res.headers };
    } catch {
      // Whatever the transport said, the caller gets the code and nothing of the request or of the cause.
      throw unavailable();
    }
  }
}

/** The registry's address as the signed token names it (`aud`): origin only, `https` unless development. */
function checkAddress(address: string, allowHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(address);
  } catch {
    throw new RegistryClientError('REGISTRY_URL_INVALID');
  }
  const scheme = parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
  if (!scheme || parsed.origin !== address) throw new RegistryClientError('REGISTRY_URL_INVALID');
  return address;
}

function privateKeyOf(privateJwk: JsonWebKey): KeyObject {
  try {
    const key = createPrivateKey({ key: privateJwk, format: 'jwk' });
    if (key.asymmetricKeyType === 'ed25519') return key;
  } catch {
    // fall through: the error of the key library is not passed on
  }
  throw new RegistryClientError('KEY_INVALID');
}

/** Rejects when `signal` aborts first: a reply that stalls, and a body that stops, end with the timeout too. */
function within<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new Error('timeout'));
    signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
    promise.then(resolve, reject);
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The error for an answer that is not the success the call expects. A registry refusal (a status below 500, the shape
 * `{"error":{"code"}}`, a code other than INTERNAL) keeps its code; anything else is `REGISTRY_UNAVAILABLE`.
 */
function refusal(raw: Raw): RegistryClientError {
  if (raw.status < 400 || raw.status >= 500) return unavailable();
  const body = parseJson(raw.text);
  const code = typeof body === 'object' && body !== null && typeof (body as { error?: { code?: unknown } }).error === 'object'
    ? (body as { error: { code?: unknown } | null }).error?.code
    : undefined;
  if (typeof code !== 'string' || !CODE.test(code) || code === 'INTERNAL') return unavailable();
  if (raw.status === 429) {
    const header = raw.headers.get('retry-after');
    if (header !== null && /^[0-9]{1,10}$/.test(header)) return new RegistryClientError(code, { retryAfter: Number(header) });
  }
  return new RegistryClientError(code);
}
