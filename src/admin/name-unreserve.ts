/** `pnpm admin:name-unreserve`: see nameScripts.ts. */
import { nameUnreserve } from './nameScripts.js';
import { runAdmin } from './runAdmin.js';

runAdmin('name-unreserve', nameUnreserve);
