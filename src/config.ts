/**
 * The registry's configuration, read once from the environment at boot and checked with zod.
 *
 * A missing or malformed variable throws {@link ConfigError}, whose message lists the variable NAMES and never a value:
 * a value can be a database password, and `src/index.ts` prints the message before it exits.
 */
import { z } from 'zod';
import { isDevelopmentEnvironment } from './lib/devEnvironment.js';
import { privateP256Of, type PrivateP256 } from './lib/p256Jwk.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  /** The service's own database role. */
  databaseUrl: string;
  /** The registry's public address, with no trailing slash: later the `iss` of receipts and the signed requests' audience. */
  publicUrl: string;
  /** The address of the published promise, served by `GET /v1/info`. */
  promiseUrl: string;
  port: number;
  logLevel: LogLevel;
  /** `production` turns on the production-only refusals of later slices. */
  nodeEnv: string | undefined;
  /** Which signer signs the registry's tokens (#4): the KMS, or for development and tests a key in the process. */
  signer: SignerConfig;
  /** How many proxies in front of the registry set `X-Forwarded-For` (Express's `trust proxy`); `0` trusts none. */
  trustProxyHops: number;
  /** The rate limits (plan A10), counted in memory on each host. */
  limits: Limits;
  /** How long a name reservation holds the name, in seconds (D-2026-12-25-011: 60 minutes; the promise says up to about an hour). */
  reservationTtlSeconds: number;
  /** How long a name stays `pending` after the confirm, and `active` after the commit, for a repeat (R5b, D-2026-12-25-011: 15 minutes). */
  commitWindowSeconds: number;
  /** R14a (#21): the notes of kind `gone` and `orphaned` one server may hold in one reissue run. The names presented as `held` are never capped; one name takes at most 8 `held` notes per server (MAX_HELD_NOTES_PER_NAME). */
  reissueMaxNotesPerServer: number;
  /** The restore state (R12a, #118): read at start. `POST /v1/names/check` still answers joined servers; every other signed route answers 503. */
  restoreState: boolean;
  /** The push of suspensions and lifts to joined servers (R8b, #14). */
  push: PushConfig;
}

export interface PushConfig {
  /** How often the push holder wakes without a change, and probes its lock session (10 s). */
  intervalSeconds: number;
  /** After how many hours of failing pushes a server is flagged for the operator (24). */
  failFlagHours: number;
  /** At most this many posts in the air at once (32). */
  maxInFlight: number;
  /** Development and tests only: lets a `push_url` be `http:` and name a private or loopback address. Refused at boot outside them. */
  allowPrivateAddresses: boolean;
}

/** Calls a minute, except `suspendPerHour` and `keysPerDay` (keys added a day). */
export interface Limits {
  publicPerMinute: number;
  badSignaturePerMinute: number;
  signedPerMinute: number;
  reservePerMinute: number;
  checkPerMinute: number;
  suspendPerHour: number;
  suspendedPerMinute: number;
  changesPerMinute: number;
  keysPerDay: number;
}

/** Each limit's variable and default. */
export const LIMIT_VARIABLES = {
  publicPerMinute: ['LIMIT_PUBLIC_PER_MINUTE', 60],
  badSignaturePerMinute: ['LIMIT_BAD_SIGNATURE_PER_MINUTE', 30],
  signedPerMinute: ['LIMIT_SIGNED_PER_MINUTE', 600],
  reservePerMinute: ['LIMIT_RESERVE_PER_MINUTE', 120],
  checkPerMinute: ['LIMIT_CHECK_PER_MINUTE', 20],
  suspendPerHour: ['LIMIT_SUSPEND_PER_HOUR', 60],
  suspendedPerMinute: ['LIMIT_SUSPENDED_PER_MINUTE', 120],
  changesPerMinute: ['LIMIT_CHANGES_PER_MINUTE', 60],
  keysPerDay: ['LIMIT_KEYS_PER_DAY', 5],
} as const satisfies Record<keyof Limits, readonly [string, number]>;

/**
 * `kms` (the default, and the only one production accepts) names the KMS key. `software` holds a P-256 private JWK; it
 * is a non-enumerable member, so a log line, `JSON.stringify` or a spread of the config does not carry it.
 */
export type SignerConfig = { kind: 'kms'; kmsKeyId: string } | { kind: 'software'; readonly privateJwk: PrivateP256['jwk'] };

export class ConfigError extends Error {
  constructor(readonly variables: readonly string[]) {
    super(`missing or malformed: ${variables.join(', ')}`);
    this.name = 'ConfigError';
  }
}

const DEFAULT_PROMISE_URL = 'https://github.com/amalitlab/amalit-registry/blob/main/docs/PROMISE.md';

/** An absolute address of one of `protocols`, with no user, password, query or fragment. */
function isAddress(value: string, protocols: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return protocols.includes(url.protocol) && url.hostname !== '' && !url.username && !url.password && !url.search && !url.hash;
}

// Every rule answers true or false only: no zod message can carry the value it saw.
/** A whole number from `min` to 1,000,000, written in digits only. */
const count = (min: number, fallback: number) =>
  z.string().regex(/^[0-9]{1,7}$/).transform(Number).refine((n) => n >= min && n <= 1_000_000).default(fallback);

/** A reservation holds a name for at most an hour: the promise says "up to about an hour", so a longer setting is refused at boot. */
export const MAX_RESERVATION_TTL_SECONDS = 3600;
const reservationTtl = z.string().regex(/^[0-9]{1,7}$/).transform(Number).refine((n) => n >= 1 && n <= MAX_RESERVATION_TTL_SECONDS).default(MAX_RESERVATION_TTL_SECONDS);

/** The commit window is 15 minutes: the promise says "up to about an hour" in all (60 to reserve, 15 to commit, 15 after), so a longer setting is refused at boot. */
export const MAX_COMMIT_WINDOW_SECONDS = 900;
const commitWindow = z.string().regex(/^[0-9]{1,7}$/).transform(Number).refine((n) => n >= 1 && n <= MAX_COMMIT_WINDOW_SECONDS).default(MAX_COMMIT_WINDOW_SECONDS);

/** After how many hours of failing pushes a server is flagged (R8b): `admin:stats` reads the same setting through {@link failFlagHoursOf}. */
const pushFailFlagHours = count(1, 24);

/** `PUSH_FAIL_FLAG_HOURS` as the registry reads it (this schema); the default, 24, when unset, blank or wrong. For scripts that load no other setting. */
export function failFlagHoursOf(raw: string | undefined): number {
  const value = (raw ?? '').trim();
  const parsed = pushFailFlagHours.safeParse(value === '' ? undefined : value);
  return parsed.success ? parsed.data : 24;
}

const flag = z.enum(['true', 'false']).default('false');

/** `RESTORE_STATE` as a put-back script reads it (R12a): only the exact word `true` (after trimming) is the restore state. */
export function restoreStateOf(raw: string | undefined): boolean {
  return (raw ?? '').trim() === 'true';
}

const limitShape = Object.fromEntries(Object.values(LIMIT_VARIABLES).map(([name, fallback]) => [name, count(1, fallback)])) as Record<
  (typeof LIMIT_VARIABLES)[keyof Limits][0],
  ReturnType<typeof count>
>;

const schema = z.object({
  DATABASE_URL: z.string().refine((v) => {
    try {
      const url = new URL(v);
      return (url.protocol === 'postgresql:' || url.protocol === 'postgres:') && url.hostname !== '';
    } catch {
      return false;
    }
  }),
  REGISTRY_PUBLIC_URL: z.string().refine((v) => isAddress(v, ['https:', 'http:']) && !v.endsWith('/')),
  PROMISE_URL: z.string().refine((v) => isAddress(v, ['https:', 'http:'])).default(DEFAULT_PROMISE_URL),
  PORT: z.string().regex(/^[0-9]{1,5}$/).transform(Number).refine((n) => n <= 65535).default(4100),
  LOG_LEVEL: z.string().transform((v) => v.toLowerCase()).pipe(z.enum(LOG_LEVELS)).optional(),
  NODE_ENV: z.string().optional(),
  SIGNER: z.enum(['kms', 'software']).default('kms'),
  // A key id, a key ARN, an alias name or an alias ARN.
  KMS_KEY_ID: z.string().regex(/^[A-Za-z0-9:/_.-]{1,2048}$/).optional(),
  // Judged below with the signer; never parsed by zod, whose message could quote it.
  SOFTWARE_SIGNER_JWK: z.string().optional(),
  TRUST_PROXY_HOPS: count(0, 0),
  RESERVATION_TTL_SECONDS: reservationTtl,
  COMMIT_WINDOW_SECONDS: commitWindow,
  REISSUE_MAX_NOTES_PER_SERVER: z.string().regex(/^[0-9]{1,9}$/).transform(Number).refine((n) => n >= 1).default(10_000),
  PUSH_INTERVAL_SECONDS: count(1, 10),
  PUSH_FAIL_FLAG_HOURS: pushFailFlagHours,
  PUSH_MAX_IN_FLIGHT: count(1, 32),
  PUSH_ALLOW_PRIVATE_ADDRESSES: flag,
  RESTORE_STATE: flag,
  ...limitShape,
});

function parseJwk(text: string | undefined): PrivateP256 | null {
  if (text === undefined) return null;
  try {
    return privateP256Of(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The variables the signer needs that are missing or wrong, judged whatever else is wrong: `KMS_KEY_ID` for `kms`; for
 * `software` a valid P-256 private JWK, and only with `NODE_ENV` `development` or `test` after trimming (A7: production refuses
 * the software signer; an allow-list, so `Production`, `prod` and an unset `NODE_ENV` count as production).
 */
function signerProblems(present: Record<string, string>): string[] {
  const kind = present.SIGNER ?? 'kms';
  if (kind === 'kms') return present.KMS_KEY_ID === undefined ? ['KMS_KEY_ID'] : [];
  if (kind !== 'software') return [];
  const problems: string[] = [];
  if (!parseJwk(present.SOFTWARE_SIGNER_JWK)) problems.push('SOFTWARE_SIGNER_JWK');
  if (!isDevelopmentEnvironment(present.NODE_ENV)) problems.push('SIGNER');
  return problems;
}

function signerOf(kind: 'kms' | 'software', present: Record<string, string>): SignerConfig {
  if (kind === 'kms') return { kind: 'kms', kmsKeyId: present.KMS_KEY_ID! };
  const signer = { kind: 'software' } as SignerConfig;
  Object.defineProperty(signer, 'privateJwk', { value: parseJwk(present.SOFTWARE_SIGNER_JWK)!.jwk, enumerable: false });
  return signer;
}

const VARIABLES = Object.keys(schema.shape) as (keyof typeof schema.shape)[];
/** Every variable the configuration reads (R12: the runbook's settings table is held to this list by a test). */
export const CONFIG_VARIABLES: readonly string[] = VARIABLES;

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  // An empty or blank variable counts as unset, so that `FOO=` in an env file takes the default or is named missing.
  const present: Record<string, string> = {};
  for (const name of VARIABLES) {
    const value = env[name];
    if (value !== undefined && value.trim() !== '') present[name] = value.trim();
  }
  const parsed = schema.safeParse(present);
  const names = new Set(signerProblems(present));
  // A push to a private address is for development and tests: production (an allow-list, as for the software signer) refuses it at boot.
  if (present.PUSH_ALLOW_PRIVATE_ADDRESSES === 'true' && !isDevelopmentEnvironment(present.NODE_ENV)) names.add('PUSH_ALLOW_PRIVATE_ADDRESSES');
  if (!parsed.success) for (const issue of parsed.error.issues) names.add(String(issue.path[0]));
  if (!parsed.success || names.size > 0) throw new ConfigError([...names].sort());
  const v = parsed.data;
  return {
    databaseUrl: v.DATABASE_URL,
    publicUrl: v.REGISTRY_PUBLIC_URL,
    promiseUrl: v.PROMISE_URL,
    port: v.PORT,
    logLevel: v.LOG_LEVEL ?? (env.VITEST ? 'silent' : 'info'),
    nodeEnv: v.NODE_ENV,
    signer: signerOf(v.SIGNER, present),
    trustProxyHops: v.TRUST_PROXY_HOPS,
    reservationTtlSeconds: v.RESERVATION_TTL_SECONDS,
    commitWindowSeconds: v.COMMIT_WINDOW_SECONDS,
    reissueMaxNotesPerServer: v.REISSUE_MAX_NOTES_PER_SERVER,
    restoreState: v.RESTORE_STATE === 'true',
    push: { intervalSeconds: v.PUSH_INTERVAL_SECONDS, failFlagHours: v.PUSH_FAIL_FLAG_HOURS, maxInFlight: v.PUSH_MAX_IN_FLIGHT, allowPrivateAddresses: v.PUSH_ALLOW_PRIVATE_ADDRESSES === 'true' },
    limits: Object.fromEntries(Object.entries(LIMIT_VARIABLES).map(([key, [name]]) => [key, v[name]])) as unknown as Limits,
  };
}

/**
 * `loadConfig`, or on a refusal `config.invalid: <names>` on stderr and exit code 1. Used by `src/index.ts`, and by
 * `scripts/docker-start.sh` before it runs a migration, so a refused configuration changes no database.
 */
export function loadConfigOrExit(env: NodeJS.ProcessEnv): Config {
  try {
    return loadConfig(env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`config.invalid: ${err.variables.join(' ')}\n`);
    process.exit(1);
  }
}
