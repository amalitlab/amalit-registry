/** `pnpm admin:identity-unblock`: see identityScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { identityUnblock } from './identityScripts.js';

runAdmin('identity-unblock', identityUnblock);
