/** `pnpm admin:names-platform-holders`: see nameScripts.ts. */
import { namesPlatformHolders } from './nameScripts.js';
import { runAdmin } from './runAdmin.js';

runAdmin('names-platform-holders', namesPlatformHolders);
