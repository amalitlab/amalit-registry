/** `pnpm admin:names-reserved`: see nameScripts.ts. */
import { namesReserved } from './nameScripts.js';
import { runAdmin } from './runAdmin.js';

runAdmin('names-reserved', namesReserved);
