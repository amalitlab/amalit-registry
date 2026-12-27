/** `pnpm admin:name-restore`: see restoreScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { nameRestore } from './restoreScripts.js';

runAdmin('name-restore', nameRestore);
