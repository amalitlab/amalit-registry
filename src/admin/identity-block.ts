/** `pnpm admin:identity-block`: see identityScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { identityBlock } from './identityScripts.js';

runAdmin('identity-block', identityBlock);
