/** `pnpm admin:server-add`: see serverScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { serverAdd } from './serverScripts.js';

runAdmin('server-add', serverAdd);
