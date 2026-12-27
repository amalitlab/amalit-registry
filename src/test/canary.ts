/**
 * The canary (U4, U5, U9): a test runs code while {@link captureOutput} collects every way a value can leave the
 * process (the logger, stdout, stderr and the error-report door), then {@link expectNoMarkers} fails if a marker,
 * or its SHA-256 in any common encoding, is in any of them.
 */
import { createHash } from 'node:crypto';
import { watchReports } from '../lib/errorReport.js';
import { redirectLogOutput } from '../lib/log.js';

export interface Captured {
  logs: string;
  stdout: string;
  stderr: string;
  reports: string;
}

type Write = typeof process.stdout.write;
const CONSOLE_TO_STDOUT = ['log', 'info', 'debug', 'trace', 'dir'] as const;
const CONSOLE_TO_STDERR = ['error', 'warn'] as const;

/**
 * Runs `fn` and returns everything written meanwhile through `redirectLogOutput` (every level), `process.stdout.write`,
 * `process.stderr.write` and `reportError`. The `console` methods are routed to the two streams too, because Vitest
 * replaces `console` with its own, which does not write through them.
 */
export async function captureOutput(fn: () => Promise<void> | void): Promise<Captured> {
  const captured: Captured = { logs: '', stdout: '', stderr: '', reports: '' };
  const undoLog = redirectLogOutput({ write: (line) => { captured.logs += line; } }, 'trace');
  const undoReports = watchReports((report) => { captured.reports += `${report}\n`; });
  const stdoutWrite = process.stdout.write;
  const stderrWrite = process.stderr.write;
  const text = (chunk: unknown) => (typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
  process.stdout.write = ((chunk: unknown) => { captured.stdout += text(chunk); return true; }) as Write;
  process.stderr.write = ((chunk: unknown) => { captured.stderr += text(chunk); return true; }) as Write;
  const saved = new Map<string, unknown>();
  const route = (names: readonly string[], to: 'stdout' | 'stderr') => {
    for (const name of names) {
      const methods = console as unknown as Record<string, unknown>;
      saved.set(name, methods[name]);
      methods[name] = (...args: unknown[]) => { captured[to] += `${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' ')}\n`; };
    }
  };
  route(CONSOLE_TO_STDOUT, 'stdout');
  route(CONSOLE_TO_STDERR, 'stderr');
  try {
    await fn();
  } finally {
    for (const [name, original] of saved) (console as unknown as Record<string, unknown>)[name] = original;
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
    undoReports();
    undoLog();
  }
  return captured;
}

/**
 * The marker and its SHA-256 as lower-case hex, base64 and base64url. The base64 form has no `=` padding, so it is also
 * found where a writer dropped the padding.
 */
export function markerForms(marker: string): string[] {
  const digest = createHash('sha256').update(marker).digest();
  return [marker, digest.toString('hex'), digest.toString('base64').replace(/=+$/, ''), digest.toString('base64url')];
}

const FORM_LABELS = ['plain', 'sha256-hex', 'sha256-base64', 'sha256-base64url'];

/**
 * Fails if any form of any marker is in any captured stream. The message names the stream, the marker by its place in
 * `markers` and the form: never the marker, which would put it in the test's own output.
 */
export function expectNoMarkers(captured: Captured, markers: string[]): void {
  const found: string[] = [];
  markers.forEach((marker, i) => {
    markerForms(marker).forEach((form, f) => {
      for (const stream of ['logs', 'stdout', 'stderr', 'reports'] as const) {
        if (captured[stream].includes(form)) found.push(`marker #${i} (${FORM_LABELS[f]}) in ${stream}`);
      }
    });
  });
  if (found.length > 0) throw new Error(`canary: ${found.join('; ')}`);
}
