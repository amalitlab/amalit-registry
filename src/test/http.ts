/** Test helper: one real HTTP request to an app on a free local port. */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';

export interface Answer {
  status: number;
  text: string;
  headers: Headers;
}

/**
 * Sends one request and closes the server before it answers, so every `close` handler of the response (the request
 * log line) has run by the time the caller reads its output.
 */
export async function call(
  app: Express,
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
): Promise<Answer> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: init.headers, body: init.body, signal: init.signal });
    return { status: res.status, text: await res.text(), headers: res.headers };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
