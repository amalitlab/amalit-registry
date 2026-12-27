/** `pnpm admin:events [--limit <n>]`: prints the newest operator_events rows, 50 by default. Read-only: it writes no event. */
import { runAdmin } from './runAdmin.js';
import { events } from './eventsScript.js';

runAdmin('events', events);
