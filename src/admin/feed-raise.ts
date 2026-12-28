/** `pnpm admin:feed-raise --to <n>`: raises the feed number after a restore, before suspensions are re-applied (R12b). Restore state only; only up. */
import { runAdmin } from './runAdmin.js';
import { feedRaise } from './restoreScripts.js';

runAdmin('feed-raise', feedRaise);
