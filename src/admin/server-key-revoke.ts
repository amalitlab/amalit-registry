/** `pnpm admin:server-key-revoke`: see serverKeyScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverKeyRevoke } from './serverKeyScripts.js';

runAdmin('server-key-revoke', serverKeyRevoke);
