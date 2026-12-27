/** `pnpm admin:events [--limit <n>]`: prints the newest operator_events rows, 50 by default. Read-only: it writes no event. */
import { runAdmin } from './runAdmin.js';
import { RegistryError } from '../lib/errors.js';

runAdmin('events', async ({ db, args }) => {
  const raw = args.limit;
  const limit = raw === undefined ? 50 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RegistryError('BAD_REQUEST');
  const rows = await db.operatorEvent.findMany({ orderBy: { id: 'desc' }, take: limit });
  for (const r of rows) {
    console.log(
      [r.id, r.createdAt.toISOString(), r.actor, r.action, r.targetKind, r.target, r.detail === null ? '' : JSON.stringify(r.detail)].join('\t'),
    );
  }
});
