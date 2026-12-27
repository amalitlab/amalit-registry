/** `pnpm admin:server-set`: see serverScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverSet } from './serverScripts.js';

runAdmin('server-set', serverSet);
