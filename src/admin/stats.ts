/** `pnpm admin:stats`: prints the registry's numbers (counts, pushes behind, claims by day). Read-only: it writes no event. */
import { runAdmin } from './runAdmin.js';
import { stats } from './statsScript.js';

runAdmin('stats', stats);
