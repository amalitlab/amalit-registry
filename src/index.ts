/**
 * The registry's entry point: check the configuration, check the database keeps no statement history (U7: `database.keeps_history`,
 * rule names only; refused outside development and test), make the signer and check it is the `current` registry key,
 * build the app, listen, and close the server and the database on SIGTERM or SIGINT. A configuration it refuses ends
 * the process with 1 before it opens a port or a database connection, and names the variables, never a value. A
 * signer it cannot make prints `signer.unavailable`, one that is not the current key `signer.not_current` (A7); both
 * end the process with 1 before it opens a port. Once the port is open the jobs start (the sweep, the claim counter's
 * flush and its cleanup); on a signal they stop, and the counter flushes once more, before the database closes.
 */
import type { Server } from 'node:http';
import { buildApp } from './app.js';
import { loadConfigOrExit } from './config.js';
import { counterCleanupJob } from './jobs/counterCleanup.js';
import { counterFlushJob } from './jobs/counterFlush.js';
import { prefixLengthJob } from './jobs/prefixLength.js';
import { startPushIfAllowed } from './jobs/push.js';
import { startRestoreHold } from './lib/restoreHost.js';
import { startJobs } from './jobs/runner.js';
import { sweepJob } from './jobs/sweep.js';
import { assertDatabaseKeepsNoHistory, DatabaseKeepsHistoryError } from './lib/assertDatabaseKeepsNoHistory.js';
import { SignerNotCurrentError } from './lib/assertSignerIsCurrent.js';
import { bootSigner } from './lib/bootSigner.js';
import { ClaimCounter } from './lib/claimCounter.js';
import { getDb } from './lib/db.js';
import { startIdentities } from './lib/identityPool.js';
import { reportError } from './lib/errorReport.js';
import { log } from './lib/log.js';
import { ChangeTokens } from './lib/changeTokens.js';
import { postChanges } from './lib/postChanges.js';
import { createDigestVault } from './lib/digestKey.js';
import { createSigner, type DigestSigner } from './lib/signer.js';

// Node prints an uncaught error with its message: report it by name and code instead, and stop.
process.on('uncaughtException', (err) => {
  reportError(err);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  reportError(err);
  process.exit(1);
});

const config = loadConfigOrExit(process.env);
log.level = config.logLevel;

const db = getDb(config.databaseUrl);
// This host's claim counts: the reserve route counts a claim when it is made (R5b) and reads the day's total for the limit.
const claimCounter = new ClaimCounter();
let server: Server | null = null;
let jobs: { stop(): Promise<void> } | null = null;

// Registered before the port opens, so a signal that arrives as it opens still closes it.
let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  log.info('server.stopping');
  const done = () =>
    void (jobs?.stop() ?? Promise.resolve())
      // The counts of the last minute would be lost otherwise.
      .then(() => claimCounter.flush(db))
      .catch((err: unknown) => reportError(err))
      .finally(() => void db.$disconnect().finally(() => process.exit(0)));
  if (!server) return done();
  server.close(done);
  server.closeIdleConnections();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

/** Prints one fixed line and ends the process with 1. */
async function refuse(line: string): Promise<never> {
  process.stderr.write(`${line}\n`);
  await db.$disconnect().catch(() => undefined);
  process.exit(1);
}

async function boot(): Promise<void> {
  // After the configuration check, before the signer and the port: a database that keeps a history of statements is refused (U7).
  try {
    await assertDatabaseKeepsNoHistory(db, { NODE_ENV: config.nodeEnv });
  } catch (err) {
    if (err instanceof DatabaseKeepsHistoryError) return refuse(err.message);
    throw err;
  }
  let signer: DigestSigner;
  try {
    signer = await createSigner(config);
  } catch {
    // The KMS's own error can name the key or the account: the line says only that there is no signer.
    return refuse('signer.unavailable');
  }
  try {
    // The boot check, then the guard that checks the signer's own key's state before every signature (R14a): a host that has not restarted after
    // `reissue-open` signs nothing. Both are `bootSigner`'s, so a test pins them (src/lib/bootSigner.test.ts).
    signer = await bootSigner(db, signer);
  } catch (err) {
    if (err instanceof SignerNotCurrentError) return refuse('signer.not_current');
    throw err;
  }
  if (stopping) return;
  // The registry's 1,024 padding ids once (waiting for the other hosts' boots), then this host's pool and its first batch: both before the port opens.
  const identityPool = await startIdentities(db);
  if (stopping) return;
  // The restore state (R12a): the put-back scripts check that a host holds this lock, so they cannot be fooled by the operator's shell.
  const restoreHold = await startRestoreHold(config);
  if (restoreHold) log.info('restore.state');
  const app = buildApp({ config, db, claimCounter, signer, identityPool, vault: createDigestVault(config) });
  server = app.listen(config.port, () => {
    const address = server?.address();
    log.info({ port: typeof address === 'object' && address ? address.port : config.port }, 'server.listening');
  });
  jobs = startJobs([sweepJob(db), counterFlushJob(db, claimCounter), counterCleanupJob(db), prefixLengthJob(db)], {
    nodeEnv: config.nodeEnv,
    databaseUrl: config.databaseUrl,
  });
  // The push (R8b): on one host at a time, by its own session lock. Not in tests (they start it themselves), and not in the restore state (R12a).
  // What keeps running in the restore state cannot change or add a name: the sweep only deletes what has expired; the identity pool refills, the
  // counter flush, the counter cleanup and the prefix length touch no `handles` row (they write identities, counters and the prefix setting).
  const push =
    config.nodeEnv === 'test'
      ? null
      : startPushIfAllowed(config, {
          db,
          tokens: new ChangeTokens({ db, signer, issuer: config.publicUrl }),
          databaseUrl: config.databaseUrl,
          intervalMs: config.push.intervalSeconds * 1000,
          failFlagHours: config.push.failFlagHours,
          maxInFlight: config.push.maxInFlight,
          post: (url, tokens) => postChanges(url, tokens, { allowPrivate: config.push.allowPrivateAddresses }),
        });
  const others = jobs;
  jobs = { stop: async () => void (await Promise.all([push?.stop(), others?.stop(), restoreHold?.release()])) };
}

void boot();
