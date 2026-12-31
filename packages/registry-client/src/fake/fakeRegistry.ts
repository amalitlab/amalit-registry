/**
 * `FakeRegistry` (R9c, amalit-registry#17): the registry, in memory, for a server's own tests. It answers the registry's routes with
 * the registry's rules, signs receipts and changes with real P-256 keys it makes at construction (so `verifyReceipt`, `verifyLink` and
 * `verifyChange` accept its output), and checks each request's signature with the registry's codes. It is test equipment: it holds a
 * name beside an id in memory, which the registry never does, and nothing in the registry's `src/` or a server's production code
 * imports it. Import it from `@amalit/registry-client/fake`. No log, no file, no network.
 *
 * Built from the issues' rules, not from the registry's code. When it and the real registry disagree, the real registry is right and
 * this file is wrong: the contract suite (`@amalit/registry-client/contract`) runs against both.
 *
 * Two clocks, on purpose. The windows of the registry (the 60-minute reservation, the 900-second commit window, the day's claim
 * count, the day's key count) go by the fake's clock, which `advance` moves. A request's signature is judged by the wall clock, as
 * the client signs with the wall clock; moving the fake's clock never makes a signed call expire.
 *
 * Not imitated: the per-minute rate limits (use `failNext` for a 429) and the push's delivery
 * (`pendingPush` gives the tokens; the server's test posts them to its own route).
 */
import { createHash, createPublicKey, randomBytes, type JsonWebKey, type KeyObject } from 'node:crypto';
import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import { z } from 'zod';
import { RegistryClient } from '../client.js';
import type { Directory } from '../directory.js';
import { receiptHash, verifyReceipt, type RegistryKeyView } from '../receipt.js';
import { generateServerKeyPair } from '../request.js';
import { hopClaimsSchema, KID, SERVER_ID } from '../schemas.js';
import { makeSigningKey, signCompact, thumbprintOf, type SigningKey } from './es256.js';

// ---- the registry's vocabulary, copied from its issues -------------------------------------------------------------------------

const STATUS: Record<string, number> = {
  BAD_REQUEST: 400, NAME_INVALID: 400, RECEIPT_INVALID: 400, PREFIX_TOO_LONG: 400,
  UNAUTHENTICATED: 401, REQUEST_SIGNATURE_INVALID: 401, REQUEST_EXPIRED: 401, REQUEST_REPLAYED: 401, KEY_NOT_ACTIVE: 401,
  SERVER_NOT_JOINED: 403, SERVER_SUSPENDED: 403, SERVER_REVOKED: 403, NOT_PERMITTED: 403, NOT_HOLDER: 403,
  RESERVATION_NOT_FOUND: 404, IDENTITY_UNKNOWN: 404, NOT_FOUND: 404,
  NAME_TAKEN: 409, RECEIPT_STALE: 409, REISSUE_OPEN: 409, REISSUE_CLOSED: 409, REISSUE_NOTE_LIMIT: 409, REHOME_CLOSED: 409, KEY_LIMIT_REACHED: 409, LAST_ACTIVE_KEY: 409,
  RATE_LIMITED: 429, CLAIM_LIMIT_REACHED: 429, INTERNAL: 500,
};

/** A refusal: the code, and for a 429 the `Retry-After` the registry sends with it. */
class Refusal extends Error {
  constructor(readonly code: string, readonly retryAfter?: number) {
    super(code);
  }
}

const RESERVATION_SECONDS = 3600;
const COMMIT_WINDOW_SECONDS = 900;
const REQUEST_WINDOW_SECONDS = 60;
const REQUEST_ID_KEPT_SECONDS = 120;
const KEYS_PER_DAY = 5;
const FEED_PAGE = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHANGE_TYP = 'amalit-change+jwt';
const RECEIPT_TYP = 'amalit-receipt+jwt';
const REQUEST_TYP = 'amalit-request+jwt';

/** The words the registry reserves from its first migration on (`reservedWords.ts` there). */
const SEED_RESERVED_WORDS = ['ama', 'hrn', 'urn', 'platform', 'server', 'hadron', 'hadronmemory', 'hadron-memory', 'host', 'staging'];
/** What the URN library refuses as a root: the five of the spec and its type, role and marker words (`validateRootName`). */
const LIBRARY_RESERVED = new Set([
  ...SEED_RESERVED_WORDS.slice(0, 5),
  'agent', 'app', 'app-user', 'ai-config', 'asset', 'edge', 'license', 'memory', 'node', 'org', 'reference', 'secret', 'session', 'subscription',
  'usage', 'user', 'abstract', 'partial', 'parent', 'plan', 'prompt', 'record', 'task', 'review', 'chat', 'chat-message', 'config', 'conversation',
  'event', 'goal', 'stage', 'condition', 'data', 'loc', 'system', 'app-mem', 'group-mem', 'priv', 'anon',
]);
const ROOT = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const ID = /^[0-9a-f]{32}$/;
const RESERVATION_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SINCE = /^(0|[1-9][0-9]{0,14})$/;

/** `'ok'`, `'invalid'` (outside the root rule, or shaped like an id) or `'reserved'` (one of the library's words, or `tmp-`). */
function verdictOf(name: string): 'ok' | 'invalid' | 'reserved' {
  if (!ROOT.test(name)) return 'invalid';
  if (LIBRARY_RESERVED.has(name)) return 'reserved';
  if (ID.test(name) || /^c[a-z0-9]{24}$/.test(name)) return 'invalid';
  return name.startsWith('tmp-') ? 'reserved' : 'ok';
}

// ---- the public types ----------------------------------------------------------------------------------------------------------

export type ServerState = 'pending' | 'joined' | 'suspended' | 'revoked';
export type FaultKind = 'network' | 'internal' | 'drop-answer';
export type NameStateView = 'free' | 'reserved' | 'pending' | 'active' | 'retired';

export interface AddServerInput {
  id: string;
  state?: ServerState;
  canSuspend?: boolean;
  claimLimitPerDay?: number;
  /** The server's address in the directory. Default `https://<id>.test`. */
  url?: string;
  /** The 2 to 8 characters between `tmp-` and `-` in the server's temporary handles. Default: made from the id. */
  prefixCode?: string;
}

export interface ForgeChangeInput {
  seq: number;
  /** Required unless `change` is `'noop'`. */
  id?: string;
  change: 'suspended' | 'lifted' | 'noop';
  /** The `kid` in the header. A key the fake holds (any state) signs; any other `kid` is written in the header and the current key signs. */
  kid?: string;
  /** The token's `typ`. Default `amalit-change+jwt`. */
  typ?: string;
}

// ---- the state -----------------------------------------------------------------------------------------------------------------

interface ServerKeyRow {
  kid: string;
  publicJwk: { kty: string; crv: string; x: string };
  state: 'active' | 'retired' | 'revoked';
  createdAt: number;
}
interface ServerRow {
  id: string;
  state: ServerState;
  canSuspend: boolean;
  claimLimitPerDay: number;
  url: string;
  handlePrefix: string;
  keys: Map<string, ServerKeyRow>;
  pushAcked: number;
  /** The identities this server holds a suspension on. */
  suspensions: Set<string>;
}
interface RegistryKeyRow extends SigningKey {
  state: RegistryKeyView['state'];
}
type NameRow =
  | { state: 'reserved'; token?: string; expires?: number }
  | { state: 'pending'; token: string; expires: number; seal: Seal }
  | { state: 'active'; token?: string; expires?: number; seal?: Seal }
  | { state: 'retired' };
interface Seal {
  receipt: string;
  retire?: string;
  kind: 'user' | 'org';
  sub?: string;
}
interface Change {
  seq: number;
  id: string;
  change: 'suspended' | 'lifted';
}
interface Call {
  serverId: string | null;
  method: string;
  path: string;
}
interface Answer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}
interface Context {
  server: ServerRow;
  kid: string;
  body: Uint8Array;
  url: URL;
  headers: Headers;
}

const claimsSchema = z.object({
  v: z.literal(1), iss: z.string(), aud: z.string(), htm: z.string(), htu: z.string(), bh: z.string(),
  iat: z.number().int().nonnegative(), exp: z.number().int().nonnegative(), jti: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
});
const reservationBody = z.object({ reservation: z.string().regex(RESERVATION_TOKEN) }).strict();
const bodies = {
  check: z.object({ names: z.array(z.string()).min(1).max(100) }).strict(),
  reserve: z.object({ name: z.string() }).strict(),
  confirm: z.object({ reservation: z.string().regex(RESERVATION_TOKEN), kind: z.enum(['user', 'org']), previousReceipt: z.string().min(1).max(4096).optional() }).strict(),
  id: z.object({ id: z.string().regex(ID) }).strict(),
  prefix: z.object({ prefix: z.string() }).strict(),
  addKey: z.object({
    publicJwk: z.object({ kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: z.string().length(43), kid: z.string().optional(), alg: z.string().optional(), use: z.string().optional() }).strict(),
  }).strict(),
  retireKey: z.object({ kid: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict(),
  rehome: z.object({ receipt: z.string().min(1).max(4096), hops: z.array(z.string().min(1).max(1024)).min(1).max(8), storedAt: z.string().min(1).max(64) }).strict(),
  reissue: z.object({
    held: z.array(z.string().min(1).max(4096)).max(100).optional(),
    gone: z.array(z.string().min(1).max(256)).max(100).optional(),
    orphaned: z.array(z.string().min(1).max(256)).max(100).optional(),
    done: z.boolean().optional(),
    linked: z.array(z.string().min(1).max(4096)).max(100).optional(),
    linkedDone: z.boolean().optional(),
  }).strict(),
};

type NoteKind = 'held' | 'gone' | 'orphaned' | 'linked';
type Verdict = 'clean' | 'review' | 'settled' | 'refused' | 'keep';
interface ReissueNote { name: string; server: string; kind: NoteKind; receiptKind?: 'user' | 'org'; id?: string; exposed?: boolean; verdict?: Verdict }
/**
 * A reissue in progress (R14a, R14b): the old key's kid, the phase, the notes taken, and the servers that sent `done` and `linkedDone`. Like
 * all of the fake, it holds ids in memory.
 */
interface ReissueRun {
  oldKid: string;
  phase: 'presenting' | 'judged';
  notes: ReissueNote[];
  done: Set<string>;
  linkedDone: Set<string>;
}
/** What a test may look at of a note (the real registry keeps a digest of the id; the fake keeps the id, as it keeps names beside ids anyway). */
export interface ReissueNoteView { name: string; server: string; kind: NoteKind; id?: string; exposed?: boolean; verdict?: Verdict }
type HeldAnswer = { status: 'noted' } | { status: 'refused'; code?: string } | { status: 'issued'; receipt: string } | { status: 'review' };
type LinkedAnswer = { status: 'matches' | 'pending' | 'review' | 'keep' | 'refuse' } | { status: 'invalid'; code: 'RECEIPT_INVALID' };
/** The `kid` of a JWS's header, `undefined` for anything that is not one (the signature check then refuses it). */
const kidOf = (jws: string): string | undefined => {
  try {
    return decodeProtectedHeader(jws).kid;
  } catch {
    return undefined;
  }
};
/** An operator refusal of the fake's reissue methods: its message is the registry's reason word. */
const operatorRefusal = (reason: string): Error => new Error(`FakeRegistry: ${reason}`);

type Route = { signed: boolean; run: (ctx: Context, fake: FakeRegistry) => Answer | Promise<Answer> };

export class FakeRegistry {
  readonly url: string;
  /** A `fetch` that answers this registry's routes. Pass it to `RegistryClient`. */
  readonly fetch: typeof fetch;

  private time: number;
  private down = false;
  private readonly servers = new Map<string, ServerRow>();
  private readonly keyOwner = new Map<string, string>();
  private readonly names = new Map<string, NameRow>();
  private readonly byToken = new Map<string, string>();
  private readonly identities = new Map<string, 'active' | 'suspended' | 'deleted'>();
  private readonly blocks = new Map<string, 'suspended' | 'deleted'>();
  private readonly changes: Change[] = [];
  private readonly changeTokens = new Map<number, string>();
  private readonly registryKeyRows: RegistryKeyRow[] = [];
  private readonly claims = new Map<string, number>();
  private readonly seenJti = new Map<string, number>();
  private readonly faults = new Map<string, FaultKind[]>();
  private readonly callLog: Call[] = [];
  private prefixLength = 0;
  private reissue: ReissueRun | null = null;
  /** A rehome in progress (R15): the revoked server, and the notes `{ name, server, verdict }`. */
  private rehomeRun: { server: string; notes: Array<{ name: string; server: string; verdict: 'noted' | 'review' | 'approved' | 'refused' }> } | null = null;
  private readonly routes: Map<string, Route>;

  /** The most `gone` and `orphaned` notes one server may hold in a reissue (the registry's `REISSUE_MAX_NOTES_PER_SERVER`, default 10000). */
  private readonly maxNotesPerServer: number;

  constructor(options: { url?: string; now?: Date; maxNotesPerServer?: number } = {}) {
    this.maxNotesPerServer = options.maxNotesPerServer ?? 10_000;
    const url = options.url ?? 'https://registry.test';
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      throw new Error('FakeRegistry: url is not an address');
    }
    if (origin !== url) throw new Error('FakeRegistry: url must be an origin: scheme and host, no path and no trailing slash');
    this.url = url;
    this.time = (options.now ?? new Date()).getTime();
    if (!Number.isFinite(this.time)) throw new Error('FakeRegistry: now is not a date');
    this.registryKeyRows.push({ ...makeSigningKey(), state: 'current' });
    for (const word of SEED_RESERVED_WORDS) this.names.set(word, { state: 'reserved' });
    this.routes = this.buildRoutes();
    this.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => this.handle(input, init)) as typeof fetch;
  }

  // ---- setting the scene ---------------------------------------------------------------------------------------------------

  async addServer(input: AddServerInput): Promise<{ kid: string; privateJwk: JsonWebKey; client: RegistryClient }> {
    if (typeof input.id !== 'string' || !SERVER_ID.test(input.id)) throw new Error('FakeRegistry.addServer: the id is not a server id');
    if (this.servers.has(input.id)) throw new Error(`FakeRegistry.addServer: server ${input.id} exists`);
    const code = input.prefixCode ?? (input.id.replace(/[^a-z0-9]/g, '').slice(0, 8).padEnd(2, 'x'));
    if (!/^[a-z0-9]{2,8}$/.test(code)) throw new Error('FakeRegistry.addServer: prefixCode is 2 to 8 lower-case letters and digits');
    const handlePrefix = `tmp-${code}-`;
    for (const other of this.servers.values()) if (other.handlePrefix === handlePrefix) throw new Error('FakeRegistry.addServer: prefixCode is taken');
    const pair = await generateServerKeyPair();
    const state = input.state ?? 'joined';
    const row: ServerRow = {
      id: input.id, state, canSuspend: input.canSuspend ?? false, claimLimitPerDay: input.claimLimitPerDay ?? 1000,
      url: input.url ?? `https://${input.id}.test`, handlePrefix, keys: new Map(),
      // A joined server is sent only the changes made after it joined (#14).
      pushAcked: this.lastSeq(), suspensions: new Set(),
    };
    this.servers.set(row.id, row);
    this.addKeyRow(row, pair.kid, pair.publicJwk as ServerKeyRow['publicJwk'], state === 'revoked' ? 'revoked' : 'active');
    const client = new RegistryClient({
      registryUrl: this.url, allowInsecureHttp: this.url.startsWith('http:'), serverId: row.id,
      key: { kid: pair.kid, privateJwk: pair.privateJwk }, fetch: this.fetch,
    });
    return { kid: pair.kid, privateJwk: pair.privateJwk, client };
  }

  /** `'revoked'` also revokes the server's keys and closes its suspensions; `'joined'` after `'pending'` starts its push at the feed's end. */
  setServerState(id: string, state: 'joined' | 'suspended' | 'revoked'): void {
    const server = this.serverOrThrow(id);
    if (server.state === 'revoked' && state !== 'revoked') throw new Error('FakeRegistry.setServerState: a revoked server is final');
    if (state === 'joined' && server.state === 'pending') server.pushAcked = this.lastSeq();
    server.state = state;
    if (state === 'revoked') {
      for (const key of server.keys.values()) key.state = 'revoked';
      const held = [...server.suspensions].sort();
      server.suspensions.clear();
      for (const identity of held) this.refresh(identity);
    }
  }

  revokeServerKey(id: string, kid: string): void {
    const key = this.serverOrThrow(id).keys.get(kid);
    if (!key) throw new Error('FakeRegistry.revokeServerKey: the server has no such key');
    key.state = 'revoked';
  }

  reserveWord(word: string): void {
    if (verdictOf(word) !== 'ok') throw new Error('FakeRegistry.reserveWord: not a name the registry would hold');
    this.sweep();
    if (this.names.has(word)) throw new Error('FakeRegistry.reserveWord: the name is claimed');
    this.names.set(word, { state: 'reserved' });
  }

  importRetired(names: string[]): void {
    for (const name of names) {
      if (verdictOf(name) !== 'ok') throw new Error('FakeRegistry.importRetired: not a name the registry would hold');
      this.names.set(name, { state: 'retired' });
    }
  }

  /** The operator's block on an identity, for an id the registry holds or one it is told of. */
  blockIdentity(id: string, kind: 'suspended' | 'deleted'): void {
    if (!ID.test(id)) throw new Error('FakeRegistry.blockIdentity: not an id');
    if (!this.identities.has(id)) this.identities.set(id, 'active');
    this.blocks.set(id, kind);
    this.refresh(id);
  }

  unblockIdentity(id: string): void {
    if (this.blocks.delete(id)) this.refresh(id);
  }

  /** A new current key; the old current key becomes `verify_only`. */
  rotateRegistryKey(): void {
    for (const key of this.registryKeyRows) if (key.state === 'current') key.state = 'verify_only';
    this.registryKeyRows.push({ ...makeSigningKey(), state: 'current' });
  }

  /**
   * Opens a reissue (R14a, `reissue-open`): the current key becomes `reissue_only`, a new key becomes `current`, every `pending` name is
   * released. From then on `POST /v1/receipts/reissue` takes what servers hold and issues nothing; a rename with a receipt under the old key
   * answers `REISSUE_OPEN`. Judging and closing are R14b's and are not imitated.
   */
  openReissue(): void {
    if (this.reissue) throw new Error('FakeRegistry.openReissue: a reissue is open');
    const old = this.currentKey();
    old.state = 'reissue_only';
    this.registryKeyRows.push({ ...makeSigningKey(), state: 'current' });
    for (const [name, row] of [...this.names]) {
      if (row.state !== 'pending') continue;
      this.names.delete(name);
      this.byToken.delete(row.token);
    }
    this.reissue = { oldKid: old.kid, phase: 'presenting', notes: [], done: new Set(), linkedDone: new Set() };
  }

  /** Opens a rehome (R15, `rehome-open`) for `serverId`, which must be revoked. */
  openRehome(serverId: string): void {
    if (this.rehomeRun) throw new Error('FakeRegistry.openRehome: a rehome is open');
    if (this.servers.get(serverId)?.state !== 'revoked') throw new Error('FakeRegistry.openRehome: the server is not revoked');
    this.rehomeRun = { server: serverId, notes: [] };
  }

  /** The notes of the open rehome (name, server, verdict), as `rehome-issue --list` prints them. */
  rehomeNotes(): Array<{ name: string; server: string; verdict: string }> {
    return (this.rehomeRun?.notes ?? []).map((n) => ({ ...n }));
  }

  /** `rehome-issue --name --server --decision`: `approve` refuses every other server's note for the name. */
  settleRehome(name: string, server: string, decision: 'approve' | 'refuse'): void {
    const run = this.rehomeRun;
    const note = run?.notes.find((n) => n.name === name && n.server === server);
    if (!run || !note) throw new Error('FakeRegistry.settleRehome: no such note');
    if (decision === 'refuse') note.verdict = 'refused';
    else {
      if (run.notes.some((n) => n.name === name && n.server !== server && n.verdict === 'approved')) throw new Error('FakeRegistry.settleRehome: the name is settled');
      note.verdict = 'approved';
      for (const n of run.notes) if (n.name === name && n.server !== server) n.verdict = 'refused';
    }
  }

  /** `rehome-close`: the notes and the run are deleted. */
  closeRehome(): void {
    this.rehomeRun = null;
  }

  /** The notes of the open reissue, in no order a caller may rely on. */
  reissueNotes(): ReissueNoteView[] {
    return (this.reissue?.notes ?? []).map((n) => ({
      name: n.name,
      server: n.server,
      kind: n.kind,
      ...(n.id === undefined ? {} : { id: n.id }),
      ...(n.exposed === undefined ? {} : { exposed: n.exposed }),
      ...(n.verdict === undefined ? {} : { verdict: n.verdict }),
    }));
  }

  /**
   * `reissue-issue --judge` (R14b): refused (an `Error` naming the registry's reason) unless presenting, no server is suspended and every
   * joined server is done. A name goes to review for two ids, two servers, one id under two names, a `gone` or `orphaned` note, or a
   * `deleted` id; every note of it is `review`, every other note `clean`. Returns the counts of names.
   */
  judgeReissue(): { clean: number; review: number } {
    const run = this.reissue;
    if (!run) throw operatorRefusal('reissue-not-open');
    if (run.phase !== 'presenting') throw operatorRefusal('reissue-not-presenting');
    const servers = [...this.servers.values()];
    if (servers.some((s) => s.state === 'suspended')) throw operatorRefusal('reissue-server-suspended');
    if (servers.some((s) => s.state === 'joined' && !run.done.has(s.id))) throw operatorRefusal('reissue-servers-not-done');
    const review = new Set<string>();
    const names = new Set(run.notes.map((n) => n.name));
    for (const name of names) {
      const mine = run.notes.filter((n) => n.name === name);
      const held = mine.filter((n) => n.kind === 'held');
      const ids = new Set(held.map((n) => `${n.receiptKind}:${n.id ?? ''}`));
      const otherName = held.some((h) => h.id !== undefined && run.notes.some((o) => o.kind === 'held' && o.id === h.id && o.name !== name));
      const deleted = held.some((h) => h.id !== undefined && this.identities.get(h.id) === 'deleted');
      if (ids.size > 1 || new Set(mine.map((n) => n.server)).size > 1 || otherName || mine.some((n) => n.kind !== 'held') || deleted) review.add(name);
    }
    for (const n of run.notes) n.verdict = review.has(n.name) ? 'review' : 'clean';
    run.phase = 'judged';
    return { clean: names.size - review.size, review: review.size };
  }

  /** `reissue-issue --name --server --decision`, or `--server --all-linked --decision` (R14b), as `settleReissueNote` does it. */
  settleReissue(input: { name: string; server: string; decision: 'issue' | 'refuse' | 'keep' } | { server: string; allLinked: true; decision: 'keep' | 'refuse' }): void {
    const run = this.reissue;
    if (!run) throw operatorRefusal('reissue-not-open');
    if (run.phase !== 'judged') throw operatorRefusal('reissue-not-judged');
    if ('allLinked' in input) {
      for (const n of run.notes) if (n.server === input.server && n.kind === 'linked' && n.verdict === 'review') n.verdict = input.decision === 'keep' ? 'keep' : 'refused';
      return;
    }
    const of = run.notes.filter((n) => n.name === input.name && n.server === input.server);
    if (input.decision === 'keep') {
      const linked = of.filter((n) => n.kind === 'linked');
      if (linked.length === 0) throw operatorRefusal('reissue-no-linked-note');
      for (const n of linked) n.verdict = 'keep';
    } else if (input.decision === 'refuse') {
      if (of.length === 0) throw operatorRefusal('reissue-no-note');
      if (of.some((n) => n.kind === 'held' && (n.verdict === 'clean' || n.verdict === 'settled'))) throw operatorRefusal('reissue-name-settled');
      for (const n of of) n.verdict = 'refused';
    } else {
      const held = of.filter((n) => n.kind === 'held');
      if (held.length === 0) throw operatorRefusal('reissue-no-held-note');
      if (!held.some((n) => n.exposed === true)) throw operatorRefusal('reissue-no-exposed-note');
      if (new Set(held.map((n) => `${n.receiptKind}:${n.id ?? ''}`)).size > 1) throw operatorRefusal('reissue-ambiguous');
      const elsewhere = run.notes.some(
        (n) => n.name === input.name && n.server !== input.server && n.kind !== 'linked' && (n.verdict === 'clean' || n.verdict === 'settled' || (n.kind === 'held' && n.exposed !== true)),
      );
      if (elsewhere) throw operatorRefusal('reissue-name-held-elsewhere');
      const ids = new Set(held.flatMap((n) => (n.id === undefined ? [] : [n.id])));
      if (run.notes.some((n) => n.kind === 'held' && (n.verdict === 'settled' || n.exposed !== true) && n.name !== input.name && n.id !== undefined && ids.has(n.id))) {
        throw operatorRefusal('reissue-id-has-name');
      }
      for (const n of run.notes) {
        if (n.name !== input.name || n.kind === 'linked') continue;
        n.verdict = n.server === input.server && n.kind === 'held' ? 'settled' : 'refused';
      }
    }
  }

  /** `reissue-close` (R14b): the old key becomes `revoked` and the run with its notes is gone. Returns the count of names left without a good receipt. */
  closeReissue(opts: { acceptIncomplete?: boolean } = {}): { withoutReceipt: number; incomplete: string[] } {
    const run = this.reissue;
    if (!run) throw operatorRefusal('reissue-not-open');
    if (run.phase !== 'judged') throw operatorRefusal('reissue-not-judged');
    if (run.notes.some((n) => n.kind === 'linked' && n.verdict === 'review')) throw operatorRefusal('reissue-linked-open');
    const incomplete = [...this.servers.values()].filter((s) => s.state === 'joined' && !run.linkedDone.has(s.id)).map((s) => s.id).sort();
    if (incomplete.length > 0 && opts.acceptIncomplete !== true) throw operatorRefusal('reissue-linked-incomplete');
    const names = new Set(run.notes.filter((n) => n.kind !== 'linked').map((n) => n.name));
    // A good receipt: an exposed held note that was issuable, or a held note under another key (still good).
    const issued = new Set(
      run.notes.filter((n) => n.kind === 'held' && (n.exposed !== true || n.verdict === 'clean' || n.verdict === 'settled')).map((n) => n.name),
    );
    const old = this.registryKeyRows.find((k) => k.kid === run.oldKid);
    if (old) old.state = 'revoked';
    this.reissue = null;
    return { withoutReceipt: [...names].filter((n) => !issued.has(n)).length, incomplete: opts.acceptIncomplete === true ? incomplete : [] };
  }

  setRegistryKeyState(kid: string, state: 'verify_only' | 'reissue_only' | 'revoked'): void {
    const key = this.registryKeyRows.find((k) => k.kid === kid);
    if (!key) throw new Error('FakeRegistry.setRegistryKeyState: no such registry key');
    key.state = state;
  }

  setPrefixLength(n: number): void {
    if (!Number.isInteger(n) || n < 0 || n > 32) throw new Error('FakeRegistry.setPrefixLength: 0 to 32');
    this.prefixLength = n;
  }

  // ---- time and faults -----------------------------------------------------------------------------------------------------

  advance(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) throw new Error('FakeRegistry.advance: seconds are a number from 0');
    this.time += seconds * 1000;
    this.sweep();
  }

  /** Every call then fails as a network error, and is not recorded. */
  setDown(down: boolean): void {
    this.down = down;
  }

  /**
   * The next call to `route` (a path such as `/v1/names/commit`) fails once: `network` before it takes effect, `internal` (a 500)
   * before it takes effect, `drop-answer` after it took effect, the answer lost. Faults of one route are used in the order given.
   */
  failNext(route: string, how: FaultKind): void {
    if (![...this.routes.keys()].some((k) => k.split(' ')[1] === route)) throw new Error(`FakeRegistry.failNext: no route ${route}`);
    if (how !== 'network' && how !== 'internal' && how !== 'drop-answer') throw new Error('FakeRegistry.failNext: network, internal or drop-answer');
    this.faults.set(route, [...(this.faults.get(route) ?? []), how]);
  }

  // ---- what a test may look at ---------------------------------------------------------------------------------------------

  registryKeys(): RegistryKeyView[] {
    return [...this.registryKeyRows]
      .sort((x, y) => (x.kid < y.kid ? -1 : x.kid > y.kid ? 1 : 0))
      .map((k) => ({ kid: k.kid, publicJwk: { ...k.publicJwk }, state: k.state }));
  }

  /** What `GET /v1/directory` serves: no pending server, servers by id and keys by kid, bytewise. */
  directory(): Directory {
    const byBytes = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    const servers = [...this.servers.values()]
      .filter((s) => s.state !== 'pending')
      .sort((x, y) => byBytes(x.id, y.id))
      .map((s) => ({
        id: s.id, url: s.url, state: s.state as 'joined' | 'suspended' | 'revoked', handlePrefix: s.handlePrefix,
        keys: [...s.keys.values()].sort((x, y) => byBytes(x.kid, y.kid)).map((k) => ({ kid: k.kid, publicJwk: { kty: k.publicJwk.kty, crv: k.publicJwk.crv, x: k.publicJwk.x }, state: k.state })),
      }));
    return { servers, registryKeys: this.registryKeys() as Directory['registryKeys'] };
  }

  /** The calls received, in order: the signing server (null if none was proved), the method and the path. No body, no query, no token. */
  calls(): Array<{ serverId: string | null; method: string; path: string }> {
    return this.callLog.map((c) => ({ ...c }));
  }

  nameState(name: string): NameStateView {
    this.sweep();
    const row = this.names.get(name);
    if (!row) return verdictOf(name) === 'reserved' ? 'reserved' : 'free';
    return row.state;
  }

  // ---- push ----------------------------------------------------------------------------------------------------------------

  /** The change tokens the registry would push to `serverId` now: those after its acked position, in order. None unless it is joined. */
  pendingPush(serverId: string): string[] {
    const server = this.serverOrThrow(serverId);
    if (server.state !== 'joined') return [];
    return this.changes.filter((c) => c.seq > server.pushAcked).slice(0, FEED_PAGE).map((c) => this.tokenOf(c));
  }

  ackPush(serverId: string, seq: number): void {
    const server = this.serverOrThrow(serverId);
    if (!Number.isInteger(seq) || seq < 0) throw new Error('FakeRegistry.ackPush: seq is a whole number from 0');
    server.pushAcked = Math.min(Math.max(server.pushAcked, seq), this.lastSeq());
  }

  /** A change token with any seq, signed by any registry key (even a revoked one) or with another `typ`, for a server's refusal tests. */
  async forgeChange(input: ForgeChangeInput): Promise<string> {
    const current = this.currentKey();
    const named = input.kid === undefined ? current : (this.registryKeyRows.find((k) => k.kid === input.kid) ?? current);
    const payload = input.change === 'noop'
      ? { v: 1, iss: this.url, seq: input.seq, change: 'noop' }
      : { v: 1, iss: this.url, seq: input.seq, id: input.id, change: input.change };
    if (input.change !== 'noop' && input.id === undefined) throw new Error('FakeRegistry.forgeChange: a suspended or lifted change needs an id');
    return signCompact(named, { typ: input.typ ?? CHANGE_TYP, kid: input.kid ?? named.kid }, payload);
  }

  // ---- internals: state ----------------------------------------------------------------------------------------------------

  private serverOrThrow(id: string): ServerRow {
    const server = this.servers.get(id);
    if (!server) throw new Error(`FakeRegistry: no server ${id}`);
    return server;
  }

  private lastSeq(): number {
    return this.changes.length === 0 ? 0 : this.changes[this.changes.length - 1]!.seq;
  }

  private currentKey(): RegistryKeyRow {
    const key = this.registryKeyRows.find((k) => k.state === 'current');
    if (!key) throw new Refusal('INTERNAL');
    return key;
  }

  private addKeyRow(server: ServerRow, kid: string, publicJwk: ServerKeyRow['publicJwk'], state: ServerKeyRow['state']): void {
    server.keys.set(kid, { kid, publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x }, state, createdAt: this.time });
    this.keyOwner.set(kid, server.id);
  }

  /** A name whose window has passed is free: its row, and the tokens of its row, go. */
  private sweep(): void {
    for (const [name, row] of this.names) {
      if ((row.state === 'reserved' || row.state === 'pending') && row.expires !== undefined && row.expires <= this.time) {
        if (row.token !== undefined) this.byToken.delete(row.token);
        this.names.delete(name);
      } else if (row.state === 'active' && row.expires !== undefined && row.expires <= this.time && row.token !== undefined) {
        this.byToken.delete(row.token);
        delete row.token;
        delete row.seal;
        delete row.expires;
      }
    }
  }

  /** The identity state rule (`refreshIdentityState.ts`): deleted if blocked as deleted, else suspended if blocked or any suspension is open, else active. */
  private refresh(id: string): 'active' | 'suspended' | 'deleted' {
    const current = this.identities.get(id);
    if (current === undefined) throw new Refusal('IDENTITY_UNKNOWN');
    const block = this.blocks.get(id);
    const open = [...this.servers.values()].some((s) => s.suspensions.has(id));
    const next = block === 'deleted' ? 'deleted' : block !== undefined || open ? 'suspended' : 'active';
    if (next === current) return current;
    if (current === 'active' || next === 'active') this.changes.push({ seq: this.lastSeq() + 1, id, change: next === 'active' ? 'lifted' : 'suspended' });
    this.identities.set(id, next);
    return next;
  }

  private tokenOf(change: Change): string {
    let token = this.changeTokens.get(change.seq);
    if (token === undefined) {
      const key = this.currentKey();
      token = signCompact(key, { typ: CHANGE_TYP, kid: key.kid }, { v: 1, iss: this.url, seq: change.seq, id: change.id, change: change.change });
      this.changeTokens.set(change.seq, token);
    }
    return token;
  }

  private signReceipt(name: string, kind: 'user' | 'org', sub: string | undefined, holder: { server: string; kid: string }): string {
    const key = this.currentKey();
    const payload = kind === 'user' ? { v: 1, iss: this.url, name, kind, sub, holder } : { v: 1, iss: this.url, name, kind, holder };
    return signCompact(key, { typ: RECEIPT_TYP, kid: key.kid }, payload);
  }

  private today(): string {
    return new Date(this.time).toISOString().slice(0, 10);
  }

  // ---- internals: the request ----------------------------------------------------------------------------------------------

  private async handle(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> {
    if (this.down) throw new TypeError('fetch failed');
    const parsed = await readRequest(input, init);
    if (new URL(parsed.url).origin !== this.url) throw new TypeError('fetch failed');
    const url = new URL(parsed.url);
    const call: Call = { serverId: null, method: parsed.method, path: url.pathname };
    this.callLog.push(call);

    const fault = this.faults.get(url.pathname)?.shift();
    if (fault === 'network') throw new TypeError('fetch failed');
    if (fault === 'internal') return respond({ status: 500, body: { error: { code: 'INTERNAL' } } });

    this.sweep();
    let answer: Answer;
    try {
      const route = this.routes.get(`${parsed.method} ${url.pathname}`);
      if (!route) throw new Refusal('NOT_FOUND');
      if (route.signed) {
        const proved = await this.authenticate(parsed, url);
        call.serverId = proved.server.id;
        answer = await route.run({ server: proved.server, kid: proved.kid, body: parsed.body, url, headers: parsed.headers }, this);
      } else {
        answer = await route.run({ server: undefined as never, kid: '', body: parsed.body, url, headers: parsed.headers }, this);
      }
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      answer = {
        status: STATUS[err.code] ?? 500, body: { error: { code: err.code } },
        ...(err.retryAfter === undefined ? {} : { headers: { 'retry-after': String(err.retryAfter) } }),
      };
    }
    if (fault === 'drop-answer') throw new TypeError('fetch failed');
    return respond(answer);
  }

  /** `authenticateServer.ts` step by step; the order of the codes is the registry's. */
  private async authenticate(request: { method: string; headers: Headers; body: Uint8Array }, url: URL): Promise<{ server: ServerRow; kid: string }> {
    const header = request.headers.get('authorization');
    if (typeof header !== 'string' || !/^Amalit-Server /.test(header)) throw new Refusal('UNAUTHENTICATED');
    const match = /^Amalit-Server +([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+) *$/.exec(header);
    if (!match || match[1]!.length > 4096) throw new Refusal('REQUEST_SIGNATURE_INVALID');
    const token = match[1]!;
    let protectedHeader: ReturnType<typeof decodeProtectedHeader>;
    try {
      protectedHeader = decodeProtectedHeader(token);
    } catch {
      throw new Refusal('REQUEST_SIGNATURE_INVALID');
    }
    const { typ, alg, kid } = protectedHeader;
    if (typ !== REQUEST_TYP || alg !== 'EdDSA' || typeof kid !== 'string' || !KID.test(kid)) throw new Refusal('REQUEST_SIGNATURE_INVALID');
    const owner = this.keyOwner.get(kid);
    const server = owner === undefined ? undefined : this.servers.get(owner);
    const key = server?.keys.get(kid);
    if (!server || !key) throw new Refusal('REQUEST_SIGNATURE_INVALID');

    let payload: Uint8Array;
    try {
      ({ payload } = await compactVerify(token, await importJWK({ kty: 'OKP', crv: 'Ed25519', x: key.publicJwk.x }, 'EdDSA'), { algorithms: ['EdDSA'] }));
    } catch {
      throw new Refusal('REQUEST_SIGNATURE_INVALID');
    }
    let claims: z.infer<typeof claimsSchema>;
    try {
      claims = claimsSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)));
    } catch {
      throw new Refusal('REQUEST_SIGNATURE_INVALID');
    }
    const bodyHash = createHash('sha256').update(request.body).digest('base64url');
    if (claims.iss !== server.id || claims.aud !== this.url || claims.htm !== request.method || claims.htu !== `${url.pathname}${url.search}` || claims.bh !== bodyHash) {
      throw new Refusal('REQUEST_SIGNATURE_INVALID');
    }
    // The signature window is the wall clock's: the client signs with it, and `advance` must not expire a signed call.
    const now = Math.floor(Date.now() / 1000);
    if (claims.exp - claims.iat > REQUEST_WINDOW_SECONDS || claims.iat > now + REQUEST_WINDOW_SECONDS || claims.exp < now - REQUEST_WINDOW_SECONDS) throw new Refusal('REQUEST_EXPIRED');

    if (server.state === 'pending') throw new Refusal('SERVER_NOT_JOINED');
    if (server.state === 'suspended') throw new Refusal('SERVER_SUSPENDED');
    if (server.state === 'revoked') throw new Refusal('SERVER_REVOKED');
    if (key.state !== 'active') throw new Refusal('KEY_NOT_ACTIVE');

    for (const [jti, until] of this.seenJti) if (until < now) this.seenJti.delete(jti);
    if (this.seenJti.has(claims.jti)) throw new Refusal('REQUEST_REPLAYED');
    this.seenJti.set(claims.jti, claims.exp + REQUEST_ID_KEPT_SECONDS);
    return { server, kid };
  }

  // ---- internals: the routes -----------------------------------------------------------------------------------------------

  private buildRoutes(): Map<string, Route> {
    const routes = new Map<string, Route>();
    const add = (method: string, path: string, signed: boolean, run: Route['run']) => routes.set(`${method} ${path}`, { signed, run });

    add('GET', '/v1/info', false, (_c, f) => ({
      status: 200,
      body: { name: 'amalit-registry', version: '0.0.0-fake', apiVersions: ['v1'], prefixLength: f.prefixLength, promise: `${f.url}/promise` },
    }));
    add('POST', '/v1/names/check', true, (c, f) => ({ status: 200, body: { results: f.checkNames(parse(bodies.check, c.body).names) } }));
    add('POST', '/v1/names/reserve', true, (c, f) => ({ status: 200, headers: { 'cache-control': 'no-store' }, body: f.reserveName(c.server, parse(bodies.reserve, c.body).name) }));
    add('POST', '/v1/names/release', true, (c, f) => {
      f.releaseReservation(parse(reservationBody, c.body).reservation);
      return { status: 204 };
    });
    add('POST', '/v1/names/confirm', true, async (c, f) => ({ status: 200, headers: { 'cache-control': 'no-store' }, body: await f.confirmName(c.server, c.kid, parse(bodies.confirm, c.body)) }));
    add('POST', '/v1/names/commit', true, (c, f) => ({ status: 200, headers: { 'cache-control': 'no-store' }, body: f.commitName(parse(reservationBody, c.body).reservation) }));

    add('POST', '/v1/receipts/rehome', true, async (c, f) => ({ status: 200, headers: { 'cache-control': 'no-store' }, body: await f.presentForRehome(c.server, c.kid, parse(bodies.rehome, c.body)) }));
    add('POST', '/v1/receipts/reissue', true, async (c, f) => ({ status: 200, headers: { 'cache-control': 'no-store' }, body: await f.presentForReissue(c.server, parse(bodies.reissue, c.body)) }));

    add('POST', '/v1/identities/suspend', true, (c, f) => {
      const { id } = parse(bodies.id, c.body);
      if (!c.server.canSuspend) throw new Refusal('NOT_PERMITTED');
      if (!f.identities.has(id)) throw new Refusal('IDENTITY_UNKNOWN');
      c.server.suspensions.add(id);
      return { status: 200, body: { state: f.refresh(id) } };
    });
    // A server lifts its own suspension, with or without `can_suspend` (#13).
    add('POST', '/v1/identities/unsuspend', true, (c, f) => {
      const { id } = parse(bodies.id, c.body);
      if (!f.identities.has(id)) throw new Refusal('IDENTITY_UNKNOWN');
      c.server.suspensions.delete(id);
      return { status: 200, body: { state: f.refresh(id) } };
    });
    add('GET', '/v1/identities/changes', true, (c, f) => {
      const keys = [...c.url.searchParams.keys()];
      if (keys.some((k) => k !== 'since')) throw new Refusal('BAD_REQUEST');
      const raw = c.url.searchParams.get('since');
      if (keys.length > 0 && (raw === null || !SINCE.test(raw))) throw new Refusal('BAD_REQUEST');
      const last = f.lastSeq();
      if (raw === null) return { status: 200, body: { last } };
      const since = Number(raw);
      c.server.pushAcked = Math.min(Math.max(c.server.pushAcked, since), last);
      return { status: 200, body: { changes: f.changes.filter((x) => x.seq > since).slice(0, FEED_PAGE).map((x) => ({ ...x })), last } };
    });
    add('POST', '/v1/identities/suspended', true, (c, f) => {
      const { prefix } = parse(bodies.prefix, c.body);
      if (!/^[0-9a-f]*$/.test(prefix) || prefix.length > 32) throw new Refusal('BAD_REQUEST');
      if (prefix.length > f.prefixLength) throw new Refusal('PREFIX_TOO_LONG');
      return { status: 200, body: { ids: [...f.identities].filter(([id, state]) => state !== 'active' && id.startsWith(prefix)).map(([id]) => id).sort() } };
    });

    add('GET', '/v1/directory', false, (c, f) => {
      const body = JSON.stringify(f.directory());
      const etag = `"${createHash('sha256').update(body).digest('base64url')}"`;
      // A strong ETag, and a 304 for a list of tags, the `W/` form and `*`, as Express answers.
      const sent = (c.headers.get('if-none-match') ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
      if (sent.includes(etag) || sent.includes('*')) return { status: 304, headers: { etag } };
      return { status: 200, body, headers: { etag } };
    });

    add('POST', '/v1/server/keys', true, (c, f) => ({ status: 200, body: f.addKey(c.server, c.kid, parse(bodies.addKey, c.body).publicJwk) }));
    add('POST', '/v1/server/keys/retire', true, (c, f) => {
      f.retireKey(c.server, c.kid, parse(bodies.retireKey, c.body).kid);
      return { status: 204 };
    });
    return routes;
  }

  private checkNames(names: string[]): Array<{ name: string; state: 'free' | 'active' | 'taken' } | { name: string; error: { code: 'NAME_INVALID' } }> {
    return names.map((name) => {
      const verdict = verdictOf(name);
      if (verdict === 'invalid') return { name, error: { code: 'NAME_INVALID' as const } };
      if (verdict === 'reserved') return { name, state: 'taken' as const };
      const row = this.names.get(name);
      if (!row) return { name, state: 'free' as const };
      return { name, state: row.state === 'active' ? ('active' as const) : ('taken' as const) };
    });
  }

  private reserveName(server: ServerRow, name: string): { reservation: string; expiresAt: string } {
    const used = this.claims.get(`${server.id}|${this.today()}`) ?? 0;
    // The day's claim limit first, before the name is looked at; it counts a reservation, not a confirm.
    if (used >= server.claimLimitPerDay) throw new Refusal('CLAIM_LIMIT_REACHED', 3600);
    const verdict = verdictOf(name);
    if (verdict === 'invalid') throw new Refusal('NAME_INVALID');
    if (verdict === 'reserved' || this.names.has(name)) throw new Refusal('NAME_TAKEN');
    const token = randomBytes(32).toString('base64url');
    const expires = this.time + RESERVATION_SECONDS * 1000;
    this.names.set(name, { state: 'reserved', token, expires });
    this.byToken.set(token, name);
    this.claims.set(`${server.id}|${this.today()}`, used + 1);
    return { reservation: token, expiresAt: new Date(expires).toISOString() };
  }

  private releaseReservation(token: string): void {
    const name = this.byToken.get(token);
    const row = name === undefined ? undefined : this.names.get(name);
    if (name === undefined || !row || (row.state !== 'reserved' && row.state !== 'pending')) return;
    this.names.delete(name);
    this.byToken.delete(token);
  }

  /** The reservation a token names, while its window has not passed. */
  private reservationOf(token: string): { name: string; row: NameRow & { expires: number } } | undefined {
    const name = this.byToken.get(token);
    const row = name === undefined ? undefined : this.names.get(name);
    if (name === undefined || !row || !('expires' in row) || row.expires === undefined || row.expires <= this.time) return undefined;
    return { name, row: row as NameRow & { expires: number } };
  }

  private async confirmName(server: ServerRow, kid: string, input: z.infer<typeof bodies.confirm>): Promise<{ id?: string; commitBy: string }> {
    const found = this.reservationOf(input.reservation);
    if (!found) throw new Refusal('RESERVATION_NOT_FOUND');
    const { name, row } = found;
    const sealed = 'seal' in row ? row.seal : undefined;
    if (sealed) {
      // A repeat: the same id and the same window, whatever `previousReceipt` says.
      if (row.state !== 'pending' && row.state !== 'active') throw new Refusal('RESERVATION_NOT_FOUND');
      if (sealed.kind !== input.kind) throw new Refusal('BAD_REQUEST');
      return { ...(sealed.sub === undefined ? {} : { id: sealed.sub }), commitBy: new Date(row.expires).toISOString() };
    }
    if (row.state !== 'reserved') throw new Refusal('RESERVATION_NOT_FOUND');

    let retire: string | undefined;
    let sub: string | undefined;
    if (input.previousReceipt !== undefined) {
      const previous = await this.checkPreviousReceipt(server, input, name);
      retire = previous.name;
      sub = previous.sub;
    } else if (input.kind === 'user') {
      sub = randomBytes(16).toString('hex');
      this.identities.set(sub, 'active');
    }
    const receipt = this.signReceipt(name, input.kind, sub, { server: server.id, kid });
    const expires = this.time + COMMIT_WINDOW_SECONDS * 1000;
    this.names.set(name, { state: 'pending', token: input.reservation, expires, seal: { receipt, ...(retire === undefined ? {} : { retire }), kind: input.kind, ...(sub === undefined ? {} : { sub }) } });
    return { ...(sub === undefined ? {} : { id: sub }), commitBy: new Date(expires).toISOString() };
  }

  /** The checks of a rename's previous receipt, in the registry's order. */
  private async checkPreviousReceipt(server: ServerRow, input: z.infer<typeof bodies.confirm>, newName: string): Promise<{ name: string; sub?: string }> {
    const previous = input.previousReceipt!;
    const keys = this.registryKeys();
    let kid: unknown;
    try {
      kid = decodeProtectedHeader(previous).kid;
    } catch {
      throw new Refusal('RECEIPT_INVALID');
    }
    if (keys.some((k) => k.kid === kid && k.state === 'reissue_only')) throw new Refusal('REISSUE_OPEN');
    let claims: Awaited<ReturnType<typeof verifyReceipt>>;
    try {
      claims = await verifyReceipt(previous, keys, { issuer: this.url });
    } catch {
      throw new Refusal('RECEIPT_INVALID');
    }
    if (claims.kind !== input.kind) throw new Refusal('BAD_REQUEST');
    if (claims.name === newName) throw new Refusal('BAD_REQUEST');
    if (this.names.get(claims.name)?.state !== 'active') throw new Refusal('RECEIPT_STALE');
    if (server.id !== claims.holder.server) throw new Refusal('NOT_HOLDER');
    return { name: claims.name, ...(claims.sub === undefined ? {} : { sub: claims.sub }) };
  }

  /**
   * `POST /v1/receipts/rehome` (R15). Imitated: the order of the checks 1 to 4 and the chain's shape (the first hop's issuer is the revoked server,
   * each `aud` is the next `iss`, the last is the caller, each hop names the receipt's id and hash) and the notes and verdicts. NOT imitated: the
   * hops' signatures and the times (`storedAt` and each `iat` against the revocation), which the real registry judges.
   */
  private async presentForRehome(server: ServerRow, kid: string, input: z.infer<typeof bodies.rehome>): Promise<{ status: string; receipt?: string }> {
    const run = this.rehomeRun;
    if (!run) throw new Refusal('REHOME_CLOSED');
    let claims: Awaited<ReturnType<typeof verifyReceipt>>;
    try {
      claims = await verifyReceipt(input.receipt, this.registryKeys(), { issuer: this.url });
    } catch {
      throw new Refusal('RECEIPT_INVALID');
    }
    if (claims.kind !== 'user' || claims.sub === undefined || claims.holder.server !== run.server) throw new Refusal('RECEIPT_INVALID');
    if (this.names.get(claims.name)?.state !== 'active') throw new Refusal('RECEIPT_STALE');
    const hops = input.hops.map((h) => {
      try {
        return hopClaimsSchema.parse(JSON.parse(Buffer.from(h.split('.')[1] ?? '', 'base64url').toString('utf8')));
      } catch {
        throw new Refusal('RECEIPT_INVALID');
      }
    });
    const rcpt = receiptHash(input.receipt);
    const linked = hops.every((h, i) => h.sub === claims.sub && h.rcpt === rcpt && (i === 0 ? h.iss === run.server : h.iss === hops[i - 1]!.aud));
    if (!linked || hops[hops.length - 1]!.aud !== server.id) throw new Refusal('RECEIPT_INVALID');
    const others = run.notes.filter((n) => n.name === claims.name && n.server !== server.id);
    let mine = run.notes.find((n) => n.name === claims.name && n.server === server.id);
    if (!mine) {
      mine = { name: claims.name, server: server.id, verdict: others.some((n) => n.verdict === 'approved') ? 'refused' : 'noted' };
      run.notes.push(mine);
    }
    if (others.some((n) => n.verdict !== 'refused') && !others.some((n) => n.verdict === 'approved')) {
      for (const n of [mine, ...others]) if (n.verdict === 'noted') n.verdict = 'review';
    }
    if (mine.verdict === 'approved') return { status: 'issued', receipt: this.signReceipt(claims.name, 'user', claims.sub, { server: server.id, kid }) };
    return { status: mine.verdict };
  }

  /** `POST /v1/receipts/reissue` as the registry answers it: in the presenting phase it checks and notes, and issues nothing; judged, R14b. */
  private async presentForReissue(server: ServerRow, input: z.infer<typeof bodies.reissue>): Promise<{ held?: HeldAnswer[]; linked?: LinkedAnswer[]; done: boolean; linkedDone?: boolean }> {
    this.sweep();
    const run = this.reissue;
    if (!run) throw new Refusal('REISSUE_CLOSED');
    // One verifier over the exposed key (shown as verify_only) and every verify_only or current key: a real receipt under an older key is noted too.
    const view = this.registryKeys()
      .filter((k) => k.kid === run.oldKid || k.state === 'verify_only' || k.state === 'current')
      .map((k) => ({ ...k, state: k.kid === run.oldKid ? ('verify_only' as const) : k.state }));
    const check = async (receipt: string): Promise<Awaited<ReturnType<typeof verifyReceipt>> | string> => {
      let claims: Awaited<ReturnType<typeof verifyReceipt>>;
      try {
        claims = await verifyReceipt(receipt, view, { issuer: this.url });
      } catch {
        return 'RECEIPT_INVALID';
      }
      if (this.names.get(claims.name)?.state !== 'active') return 'RECEIPT_STALE';
      if (claims.holder.server !== server.id) return 'NOT_HOLDER';
      return claims;
    };
    if (run.phase === 'judged') return this.presentJudged(run, server, input, view, check);
    if (input.linked !== undefined || input.linkedDone !== undefined) throw new Refusal('BAD_REQUEST');
    const { held = [], gone = [], orphaned = [] } = input;
    const alreadyDone = run.done.has(server.id);
    // After `done`, only `held` under the NEW key, until the judging (#22 point 4); `gone` and `orphaned` are what `done` closes.
    if (alreadyDone && gone.length + orphaned.length > 0) throw new Refusal('BAD_REQUEST');
    const newKid = this.currentKey().kid;
    for (const name of [...gone, ...orphaned]) if (verdictOf(name) === 'invalid') throw new Refusal('BAD_REQUEST');
    const out: { held?: HeldAnswer[]; done: boolean } = { done: alreadyDone };
    const notesBefore = [...run.notes];
    if (input.held !== undefined) {
      out.held = [];
      for (const receipt of held) {
        const kid = kidOf(receipt);
        const claims = await check(receipt);
        if (typeof claims === 'string') {
          out.held.push({ status: 'refused', code: claims });
          continue;
        }
        if (alreadyDone && kid !== newKid) {
          out.held.push({ status: 'refused', code: 'REISSUE_CLOSED' });
          continue;
        }
        const exposed = kid === run.oldKid;
        const same = run.notes.some(
          (n) => n.kind === 'held' && n.name === claims.name && n.server === server.id && n.id === claims.sub && n.receiptKind === claims.kind && n.exposed === exposed,
        );
        if (!same) run.notes.push({ name: claims.name, server: server.id, kind: 'held', receiptKind: claims.kind, exposed, ...(claims.sub === undefined ? {} : { id: claims.sub }) });
        out.held.push({ status: 'noted' });
      }
    }
    for (const [kind, names] of [['gone', gone], ['orphaned', orphaned]] as const) {
      for (const name of names) {
        if (this.names.get(name)?.state !== 'active') continue;
        if (!run.notes.some((n) => n.kind === kind && n.name === name && n.server === server.id)) run.notes.push({ name, server: server.id, kind });
      }
    }
    // The caps, as the registry has them: the whole call is refused and nothing it noted stays (`REISSUE_NOTE_LIMIT`). `gone` and `orphaned` notes
    // per server are capped by the configuration; one name takes at most 8 `held` notes from one server; the number of names is never capped.
    const mine = run.notes.filter((n) => n.server === server.id);
    const perName = new Map<string, number>();
    for (const n of mine) if (n.kind === 'held') perName.set(n.name, (perName.get(n.name) ?? 0) + 1);
    if (mine.filter((n) => n.kind !== 'held').length > this.maxNotesPerServer || [...perName.values()].some((n) => n > 8)) {
      run.notes = notesBefore;
      throw new Refusal('REISSUE_NOTE_LIMIT');
    }
    if (input.done === true) {
      run.done.add(server.id);
      out.done = true;
    }
    return out;
  }

  /** The judged phase (R14b), as `presentForReissue` answers it: issue for clean or settled held notes; `linked` per the delta. */
  private async presentJudged(
    run: ReissueRun,
    server: ServerRow,
    input: z.infer<typeof bodies.reissue>,
    view: RegistryKeyView[],
    check: (receipt: string) => Promise<Awaited<ReturnType<typeof verifyReceipt>> | string>,
  ): Promise<{ held?: HeldAnswer[]; linked?: LinkedAnswer[]; done: boolean; linkedDone: boolean }> {
    if (input.gone !== undefined || input.orphaned !== undefined || input.done !== undefined) throw new Refusal('BAD_REQUEST');
    const out: { held?: HeldAnswer[]; linked?: LinkedAnswer[]; done: boolean; linkedDone: boolean } = { done: run.done.has(server.id), linkedDone: false };
    const holderNotes = (name: string, holder: string, kind: 'user' | 'org', id: string | undefined) =>
      run.notes.filter((n) => n.kind === 'held' && n.name === name && n.server === holder && n.receiptKind === kind && n.id === id);
    if (input.held !== undefined) {
      out.held = [];
      for (const receipt of input.held) {
        const claims = await check(receipt);
        if (typeof claims === 'string') {
          out.held.push({ status: 'refused', code: claims });
          continue;
        }
        // Only a receipt under the exposed key is issued anew; one under another key is still good (REISSUE_CLOSED for the item).
        if (kidOf(receipt) !== run.oldKid) {
          out.held.push({ status: 'refused', code: 'REISSUE_CLOSED' });
          continue;
        }
        const note = holderNotes(claims.name, server.id, claims.kind, claims.sub).find((n) => n.exposed === true);
        if (!note) out.held.push({ status: 'refused', code: 'RECEIPT_INVALID' });
        else if (note.verdict === 'clean' || note.verdict === 'settled') {
          out.held.push({ status: 'issued', receipt: this.signReceipt(claims.name, claims.kind, claims.sub, { server: claims.holder.server, kid: claims.holder.kid }) });
        } else if (note.verdict === 'refused') out.held.push({ status: 'refused' });
        else out.held.push({ status: 'review' });
      }
    }
    if (input.linked !== undefined) {
      out.linked = [];
      for (const receipt of input.linked) {
        let claims: Awaited<ReturnType<typeof verifyReceipt>>;
        try {
          claims = await verifyReceipt(receipt, view.filter((k) => k.kid === run.oldKid), { issuer: this.url });
        } catch {
          out.linked.push({ status: 'invalid', code: 'RECEIPT_INVALID' });
          continue;
        }
        // The holder's notes under any key: the name, id and holder are the same, so the account is genuine.
        const holder = holderNotes(claims.name, claims.holder.server, claims.kind, claims.sub);
        if (holder.some((n) => n.verdict === 'clean' || n.verdict === 'settled')) {
          out.linked.push({ status: 'matches' });
          continue;
        }
        if (holder.some((n) => n.verdict === 'review' || n.verdict === undefined)) {
          out.linked.push({ status: 'pending' });
          continue;
        }
        let note = run.notes.find((n) => n.kind === 'linked' && n.name === claims.name && n.server === server.id);
        if (!note) {
          note = { name: claims.name, server: server.id, kind: 'linked', receiptKind: claims.kind, ...(claims.sub === undefined ? {} : { id: claims.sub }), verdict: 'review' };
          run.notes.push(note);
        }
        out.linked.push({ status: note.verdict === 'keep' ? 'keep' : note.verdict === 'refused' ? 'refuse' : 'review' });
      }
    }
    if (input.linkedDone === true) run.linkedDone.add(server.id);
    out.linkedDone = run.linkedDone.has(server.id);
    return out;
  }

  private commitName(token: string): { receipt: string } {
    const found = this.reservationOf(token);
    const row = found?.row;
    if (!found || !row || !('seal' in row) || !row.seal || (row.state !== 'pending' && row.state !== 'active')) throw new Refusal('RESERVATION_NOT_FOUND');
    if (row.state === 'pending') {
      const { seal } = row;
      if (seal.retire !== undefined) {
        // A rename: the new name goes active and the old one retired together, or neither; a lost race frees the new name.
        if (this.names.get(seal.retire)?.state !== 'active') {
          this.names.delete(found.name);
          this.byToken.delete(token);
          throw new Refusal('RECEIPT_STALE');
        }
        this.names.set(seal.retire, { state: 'retired' });
      }
      this.names.set(found.name, { state: 'active', token, seal, expires: this.time + COMMIT_WINDOW_SECONDS * 1000 });
    }
    return { receipt: row.seal.receipt };
  }

  private addKey(server: ServerRow, callerKid: string, jwk: { kty: 'OKP'; crv: 'Ed25519'; x: string }): { kid: string } {
    const active = [...server.keys.values()].filter((k) => k.state === 'active');
    if (!active.some((k) => k.kid === callerKid)) throw new Refusal('KEY_NOT_ACTIVE');
    let valid: KeyObject;
    try {
      valid = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: 'jwk' });
    } catch {
      throw new Refusal('BAD_REQUEST');
    }
    if (valid.asymmetricKeyType !== 'ed25519') throw new Refusal('BAD_REQUEST');
    if (active.length >= 2) throw new Refusal('KEY_LIMIT_REACHED');
    const kid = thumbprintOf({ kty: 'OKP', crv: 'Ed25519', x: jwk.x });
    if (this.keyOwner.has(kid)) throw new Refusal('BAD_REQUEST');
    const lately = [...server.keys.values()].filter((k) => k.createdAt > this.time - DAY_MS).length;
    if (lately >= KEYS_PER_DAY) throw new Refusal('RATE_LIMITED', 86_400);
    this.addKeyRow(server, kid, { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, 'active');
    return { kid };
  }

  private retireKey(server: ServerRow, callerKid: string, kid: string): void {
    const active = [...server.keys.values()].filter((k) => k.state === 'active');
    if (!active.some((k) => k.kid === callerKid)) throw new Refusal('KEY_NOT_ACTIVE');
    if (!active.some((k) => k.kid === kid)) throw new Refusal('BAD_REQUEST');
    if (active.length === 1) throw new Refusal('LAST_ACTIVE_KEY');
    server.keys.get(kid)!.state = 'retired';
  }
}

// ---- helpers -------------------------------------------------------------------------------------------------------------------

function parse<T>(schema: z.ZodType<T>, body: Uint8Array): T {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new Refusal('BAD_REQUEST');
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new Refusal('BAD_REQUEST');
  return result.data;
}

/** `fetch` is given a `Request`, or a URL (a string or a `URL`) and an init; the body is read as bytes, as the signature's hash needs. */
async function readRequest(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<{ method: string; url: string; headers: Headers; body: Uint8Array }> {
  if (input instanceof Request) {
    const merged = new Headers(input.headers);
    if (init?.headers) for (const [k, v] of new Headers(init.headers as ConstructorParameters<typeof Headers>[0])) merged.set(k, v);
    const bytes = init?.body === undefined || init.body === null ? new Uint8Array(await input.arrayBuffer()) : await bytesOf(init.body);
    return { method: (init?.method ?? input.method).toUpperCase(), url: input.url, headers: merged, body: bytes };
  }
  return {
    method: (init?.method ?? 'GET').toUpperCase(),
    url: String(input),
    headers: new Headers((init?.headers ?? {}) as ConstructorParameters<typeof Headers>[0]),
    body: init?.body === undefined || init.body === null ? new Uint8Array() : await bytesOf(init.body),
  };
}

async function bytesOf(body: NonNullable<RequestInit['body']>): Promise<Uint8Array> {
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return new Uint8Array(await new Response(body as ConstructorParameters<typeof Response>[0]).arrayBuffer());
}

function respond(answer: Answer): Response {
  const headers = new Headers(answer.headers);
  if (answer.status === 204 || answer.status === 304 || answer.body === undefined) return new Response(null, { status: answer.status, headers });
  headers.set('content-type', 'application/json');
  return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body), { status: answer.status, headers });
}
