/** `pnpm admin:server-suspend`: see serverScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverSuspend } from './serverScripts.js';

runAdmin('server-suspend', serverSuspend);
