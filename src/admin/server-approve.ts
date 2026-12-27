/** `pnpm admin:server-approve`: see serverScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverApprove } from './serverScripts.js';

runAdmin('server-approve', serverApprove);
