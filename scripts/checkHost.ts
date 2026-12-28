/**
 * The host check (R12, amalit-registry#20): what the promise needs of the host, one line per check: `PASS <check>`, `FAIL <check>` or
 * `MANUAL <check>`. Exit 1 on any FAIL. A FAIL line names the check and a fixed reason, never a value (no setting, no key id, no address, no
 * message of the KMS or the database): the output is kept in the issue.
 *
 * Automatic: the settings of U7 (`findHistoryViolations`, R10); the service role cannot change the schema; the signer signs a test digest that
 * verifies with the current registry key's public half in `registry_keys`; the KMS key is P-256, sign-only and has no key material outside
 * the KMS (`Origin` `AWS_KMS`: a key imported from outside has a copy elsewhere); the database clock and the host clock differ by under 2
 * seconds. Manual: what only a person on the host can look at.
 */
import { createHash, randomBytes } from 'node:crypto';
import { p256 } from '@noble/curves/nist.js';
import type { PrismaClient } from '../src/generated/prisma/index.js';
import { findHistoryViolations, type DatabaseSettings } from '../src/lib/assertDatabaseKeepsNoHistory.js';
import { publicP256Of, pointOf } from '../src/lib/p256Jwk.js';
import type { DigestSigner } from '../src/lib/signer.js';

export interface KeyDescription { keySpec: string | undefined; keyUsage: string | undefined; origin: string | undefined; keyState: string | undefined }

export interface CheckHostDeps {
  db: Pick<PrismaClient, '$queryRaw'>;
  readSettings: () => Promise<DatabaseSettings>;
  /** `has_schema_privilege(current_user, 'public', 'CREATE')`; the default reads it from `db`. */
  serviceRoleCanCreate?: () => Promise<boolean>;
  signer: () => Promise<DigestSigner>;
  /** The KMS's description of the configured key; null when the host runs the software signer. */
  describeKey: (() => Promise<KeyDescription>) | null;
  hostNow: () => number;
}

/** The two clocks may differ by less than this. */
export const MAX_CLOCK_SKEW_MS = 2000;

type Result = { ok: true } | { ok: false; reason: string };
const pass: Result = { ok: true };
const fail = (reason: string): Result => ({ ok: false, reason });

async function attempt(run: () => Promise<Result>, reason: string): Promise<Result> {
  try {
    return await run();
  } catch {
    return fail(reason);
  }
}

export const MANUAL_CHECKS: readonly { check: string; look: string }[] = [
  { check: 'log-retention', look: 'application and proxy logs, including the proxy error log: kept 14 days, then deleted (the rotation setting and the oldest file on disk)' },
  { check: 'backup-retention', look: 'WAL archive, daily database snapshots, and any disk or machine snapshot of the host: each kept 3 days, never longer (the lifecycle rule and the oldest object of each)' },
  { check: 'proxy-log-content', look: 'a request to /v1/names/* and /v1/receipts/* leaves no client address and no body in the proxy access log, and nothing in the proxy error log or the temporary body files; grep the proxy output for the address you called from' },
  { check: 'proxy-caching', look: 'the proxy caches only the public GET routes: GET /v1/servers and GET /.well-known/jwks.json (no other route has a cache zone; check the proxy configuration)' },
];

export async function runCheckHost(deps: CheckHostDeps, out: (line: string) => void): Promise<number> {
  let failed = false;
  const report = (check: string, result: Result): void => {
    if (!result.ok) failed = true;
    out(result.ok ? `PASS ${check}` : `FAIL ${check}: ${result.reason}`);
  };

  report('database-history', await attempt(async () => {
    const violations = findHistoryViolations(await deps.readSettings());
    return violations.length === 0 ? pass : fail(violations.join(', '));
  }, 'the settings could not be read'));

  report('service-role', await attempt(async () => {
    const canCreate = deps.serviceRoleCanCreate
      ? await deps.serviceRoleCanCreate()
      : (await deps.db.$queryRaw<{ c: boolean }[]>`SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS c`)[0]?.c === true;
    return canCreate ? fail('the service role can create objects in the schema') : pass;
  }, 'the role could not be read'));

  report('signer', await attempt(async () => {
    const signer = await deps.signer();
    const rows = await deps.db.$queryRaw<{ kid: string; public_jwk: unknown }[]>`SELECT kid, public_jwk FROM registry_keys WHERE state = 'current'`;
    const current = rows[0];
    if (rows.length !== 1 || !current) return fail('there is not exactly one current registry key');
    const publicJwk = publicP256Of(current.public_jwk);
    if (!publicJwk || signer.kid !== current.kid) return fail('the signer is not the current registry key');
    const digest = createHash('sha256').update(randomBytes(32)).digest();
    const signature = await signer.signDigest(digest);
    return p256.verify(signature, digest, pointOf(publicJwk), { prehash: false, lowS: true }) ? pass : fail('the signature does not verify with the current registry key');
  }, 'the signer failed'));

  report('kms-key', await (deps.describeKey === null
    ? Promise.resolve(fail('the host runs the software signer, not a KMS key'))
    : attempt(async () => {
        const key = await deps.describeKey!();
        if (key.keySpec !== 'ECC_NIST_P256') return fail('the key is not P-256');
        if (key.keyUsage !== 'SIGN_VERIFY') return fail('the key is not a signing key');
        if (key.origin !== 'AWS_KMS') return fail('the key material was made outside the KMS (a copy may exist)');
        if (key.keyState !== 'Enabled') return fail('the key is not enabled');
        return pass;
      }, 'the key could not be described')));

  report('clock', await attempt(async () => {
    const rows = await deps.db.$queryRaw<{ ms: number }[]>`SELECT (extract(epoch from clock_timestamp()) * 1000)::float8 AS ms`;
    const skew = Math.abs((rows[0]?.ms ?? Number.NaN) - deps.hostNow());
    return skew < MAX_CLOCK_SKEW_MS ? pass : fail('the database clock and the host clock differ by 2 seconds or more');
  }, 'the clock could not be read'));

  for (const { check, look } of MANUAL_CHECKS) out(`MANUAL ${check}: ${look}`);
  return failed ? 1 : 0;
}
