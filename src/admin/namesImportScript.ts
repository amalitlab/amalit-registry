/**
 * The main of `names-import` (R11, amalit-registry#19): loads a file of names (UTF-8, one a line) as `retired` or `reserved` before
 * the first server joins. One import, ONE operator event, in the SAME transaction (a refused import writes no event and changes
 * nothing). `--dry-run` runs the whole import and rolls it back: no row, no event, the same counts.
 *
 * The output is counts and line numbers. It never holds a name, the file's path or a hash of either (U4, U5, U10): the file may hold
 * names that came from a real server. The event row holds six counts and the state asked for as its target.
 *
 * Exit codes: 0 when every line was loaded or was already in place; 1 for `names-invalid` (a line is not loadable: nothing was
 * loaded; `--skip-invalid` loads the rest and exits 0) and for `names-conflicts` (the rest was loaded, and the names it prints by
 * line number were left as they are: the operator deals with them before a server is approved).
 */
import { readFile } from 'node:fs/promises';
import { importNames, type ImportResult, type ImportState } from '../lib/importNames.js';
import { RegistryError } from '../lib/errors.js';
import { OperatorError } from '../lib/operatorError.js';
import { recordOperatorEvent } from '../lib/recordOperatorEvent.js';
import type { AdminContext } from './runAdmin.js';

/** A big file is one transaction on purpose (all or nothing), so the default 5 s of an interactive transaction is not enough. */
const TRANSACTION_MS = 10 * 60_000;
const KNOWN_FLAGS = new Set(['file', 'as', 'skip-invalid', 'dry-run', 'actor']);

class DryRunRollback extends Error {}

const flagOf = (ctx: AdminContext, flag: string): boolean => {
  const v = ctx.args[flag];
  if (v === undefined) return false;
  if (v !== true) throw new RegistryError('BAD_REQUEST'); // a flag that takes no value was given one
  return true;
};

function report(out: ImportResult, dryRun: boolean): string[] {
  return [
    `inserted: ${out.inserted}`,
    `taken-over: ${out.takenOver}`,
    `present: ${out.present}`,
    `invalid: ${out.invalid.length}`,
    `conflicts: ${out.conflicts.length}`,
    `lines: ${out.lines}`,
    ...(out.platformCovered.length > 0 ? [`platform-covered: ${out.platformCovered.length}`] : []),
    ...(out.invalid.length > 0 ? [`invalid lines: ${out.invalid.join(' ')}`] : []),
    ...(out.conflicts.length > 0 ? [`conflict lines: ${out.conflicts.join(' ')}`] : []),
    ...(out.platformCovered.length > 0 ? [`platform-covered lines: ${out.platformCovered.join(' ')}`] : []),
    ...(dryRun ? ['dry-run: nothing was written'] : []),
  ];
}

export async function namesImport(ctx: AdminContext): Promise<readonly string[]> {
  for (const flag of Object.keys(ctx.args)) if (!KNOWN_FLAGS.has(flag)) throw new RegistryError('BAD_REQUEST');
  const file = ctx.args.file;
  const as = ctx.args.as;
  if (typeof file !== 'string' || file === '') throw new RegistryError('BAD_REQUEST');
  if (as !== 'retired' && as !== 'reserved') throw new RegistryError('BAD_REQUEST');
  const skipInvalid = flagOf(ctx, 'skip-invalid');
  const dryRun = flagOf(ctx, 'dry-run');

  // A read error carries the path in its message: it is turned into a code here, never passed on (U5).
  const text = await readFile(file, 'utf8').catch(() => {
    throw new RegistryError('BAD_REQUEST');
  });
  const names = text.split(/\r?\n/);
  if (names[names.length - 1] === '') names.pop(); // the newline that ends the last line is not a line

  let result: ImportResult | undefined;
  try {
    await ctx.db.$transaction(
      async (tx) => {
        result = await importNames(tx, { names, as: as as ImportState, skipInvalid });
        if (!result.loaded) throw new DryRunRollback(); // nothing was loaded, so there is nothing to record
        if (dryRun) throw new DryRunRollback();
        await recordOperatorEvent(tx, {
          actor: ctx.actor,
          action: 'names-import',
          targetKind: 'names',
          target: as,
          detail: { inserted: result.inserted, takenOver: result.takenOver, present: result.present, invalid: result.invalid.length, conflicts: result.conflicts.length, lines: result.lines },
        });
      },
      { timeout: TRANSACTION_MS },
    );
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }

  const out = result!;
  const lines = report(out, dryRun);
  if (!out.loaded) throw new OperatorError('names-invalid', [], ['nothing was loaded', ...lines]);
  if (out.conflicts.length > 0) throw new OperatorError('names-conflicts', [], [dryRun ? 'a real run would leave these names as they are' : 'the rest was loaded; these names were left as they are', ...lines]);
  return lines;
}
