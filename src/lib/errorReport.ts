/**
 * The only door for error tracking (U9). The first release sends errors to no outside service: a report is one
 * `log.error` line. A tracker added later goes behind this function, so the canary (src/test/canary.ts) watches what
 * it would receive.
 *
 * A report holds the error's name, its code and its stack frames, and the request id: never the message, a body, a
 * header or a database statement. A thrown value that is not an `Error` is reported by its type alone.
 */
import { log, serializeError } from './log.js';

export interface ErrorReport {
  err: unknown;
  requestId?: string;
}

const listeners = new Set<(report: string) => void>();

export function reportError(err: unknown, requestId?: string): void {
  const report: ErrorReport = {
    err: err instanceof Error ? serializeError(err) : { name: `non-error ${err === null ? 'null' : typeof err}` },
    ...(requestId ? { requestId } : {}),
  };
  for (const listener of listeners) listener(JSON.stringify(report));
  log.error(report, 'error.reported');
}

/** Test hook: calls `listener` with each report as a tracker would receive it. Returns the undo. */
export function watchReports(listener: (report: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
