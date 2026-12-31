/** `pnpm admin:rehome-close`: see rehomeScripts.ts. */
import { runAdmin } from './runAdmin.js';
import { rehomeClose } from './rehomeScripts.js';

runAdmin('rehome-close', rehomeClose);
