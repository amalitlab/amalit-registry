/**
 * The mains of the three reserved-word scripts (R5a). `name-reserve` and `name-unreserve` each run ONE operation and ONE operator
 * event in the SAME transaction (a refusal rolls both back, so a failed script writes no event and changes nothing):
 * `targetKind: 'name'`, `target: <word>`, no detail. `names-reserved` only reads and writes no event.
 *
 * U10: no command takes a name and an id together; these take a word and nothing else. They print `ok` or `failed: <reason>`, and
 * `names-reserved` prints the words after `ok`, one a line.
 */
import { RegistryError } from '../lib/errors.js';
import { platformNameHolders } from '../lib/platformNameHolders.js';
import { listReservedWords, reserveWord, unreserveWord } from '../lib/reservedWords.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import type { Prisma } from '../generated/prisma/index.js';
import type { AdminContext } from './runAdmin.js';

const wordOf = (ctx: AdminContext): string => {
  const v = ctx.args.word;
  if (typeof v !== 'string' || v === '') throw new RegistryError('BAD_REQUEST');
  return v;
};

async function run(ctx: AdminContext, action: 'name-reserve' | 'name-unreserve', word: string, op: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  await ctx.db.$transaction(async (tx) => {
    await op(tx);
    await recordOperatorEvent(tx, { actor: ctx.actor, action, targetKind: 'name', target: word });
  });
}

export async function nameReserve(ctx: AdminContext): Promise<void> {
  const word = wordOf(ctx);
  await run(ctx, 'name-reserve', word, (tx) => reserveWord(tx, word));
}

export async function nameUnreserve(ctx: AdminContext): Promise<void> {
  const word = wordOf(ctx);
  await run(ctx, 'name-unreserve', word, (tx) => unreserveWord(tx, word));
}

export async function namesReserved(ctx: AdminContext): Promise<readonly string[]> {
  return listReservedWords(ctx.db);
}

/** `names-platform-holders` (amalit-registry#152): the preflight of the platform-name reservation. Read only, no event; one `<name> <state>` line a row. */
export async function namesPlatformHolders(ctx: AdminContext): Promise<readonly string[]> {
  return (await platformNameHolders(ctx.db)).map((h) => `${h.name} ${h.state}`);
}
