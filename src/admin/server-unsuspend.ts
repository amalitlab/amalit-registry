/** `pnpm admin:server-unsuspend`: see serverScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverUnsuspend } from './serverScripts.js';

runAdmin('server-unsuspend', serverUnsuspend);
