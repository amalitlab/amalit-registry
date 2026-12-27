/** `pnpm admin:identity-restore`: see restoreScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { identityRestore } from './restoreScripts.js';

runAdmin('identity-restore', identityRestore);
