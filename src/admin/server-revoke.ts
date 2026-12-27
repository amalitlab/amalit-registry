/** `pnpm admin:server-revoke`: see serverScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverRevoke } from './serverScripts.js';

runAdmin('server-revoke', serverRevoke);
