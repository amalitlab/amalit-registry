/**
 * The registry's entry point: check the configuration, build the app, listen, and close the server and the database
 * on SIGTERM or SIGINT. A configuration it refuses ends the process with 1 before it opens a port or a database
 * connection, and names the variables, never a value.
 */
import type { Server } from 'node:http';
import { buildApp } from './app.js';
import { loadConfigOrExit } from './config.js';
import { getDb } from './lib/db.js';
import { reportError } from './lib/errorReport.js';
import { log } from './lib/log.js';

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
const app = buildApp({ config, db });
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

server = app.listen(config.port, () => {
  const address = server?.address();
  log.info({ port: typeof address === 'object' && address ? address.port : config.port }, 'server.listening');
});
