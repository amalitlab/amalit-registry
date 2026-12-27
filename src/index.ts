/**
 * The registry's entry point: check the configuration, make the signer and check it is the `current` registry key,
 * build the app, listen, and close the server and the database on SIGTERM or SIGINT. A configuration it refuses ends
 * the process with 1 before it opens a port or a database connection, and names the variables, never a value. A
 * signer it cannot make prints `signer.unavailable`, one that is not the current key `signer.not_current` (A7); both
 * end the process with 1 before it opens a port.
 */
import type { Server } from 'node:http';
import { buildApp } from './app.js';
import { loadConfigOrExit } from './config.js';
import { assertSignerIsCurrent, SignerNotCurrentError } from './lib/assertSignerIsCurrent.js';
import { getDb } from './lib/db.js';
import { reportError } from './lib/errorReport.js';
import { log } from './lib/log.js';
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
let server: Server | null = null;

// Registered before the port opens, so a signal that arrives as it opens still closes it.
let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  log.info('server.stopping');
  const done = () => void db.$disconnect().finally(() => process.exit(0));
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
  let signer: DigestSigner;
  try {
    signer = await createSigner(config);
  } catch {
    // The KMS's own error can name the key or the account: the line says only that there is no signer.
    return refuse('signer.unavailable');
  }
  try {
    await assertSignerIsCurrent(db, signer);
  } catch (err) {
    if (err instanceof SignerNotCurrentError) return refuse('signer.not_current');
    throw err;
  }
  if (stopping) return;
  // The routes that sign arrive with R5b; until then the signer is only checked here.
  const app = buildApp({ config, db });
  server = app.listen(config.port, () => {
    const address = server?.address();
    log.info({ port: typeof address === 'object' && address ? address.port : config.port }, 'server.listening');
  });
}

void boot();
