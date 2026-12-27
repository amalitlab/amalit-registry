/**
 * A fake server for the push tests (R8b, amalit-registry#14): a local HTTP server that records the bodies it gets and answers as the
 * test tells it. Its `push_url` is `http://127.0.0.1:<port>/push`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface PushCall {
  at: number;
  changes: string[];
  raw: string;
  method: string;
  path: string;
  contentType: string | undefined;
}

export type Answerer = (call: PushCall, res: ServerResponse, req: IncomingMessage) => void;

export interface FakePush {
  url: string;
  port: number;
  calls: PushCall[];
  /** Every token received, in the order received (a repeat included). */
  tokens(): string[];
  /** The `seq` of every token received, in order (read from the token's payload; the tests sign real tokens). */
  seqs(): number[];
  answer(next: Answerer): void;
  close(): Promise<void>;
}

export const noContent: Answerer = (_call, res) => void res.writeHead(204).end();

const seqOf = (token: string): number => (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { seq: number }).seq;

export async function startFakePush(answer: Answerer = noContent): Promise<FakePush> {
  let current = answer;
  const calls: PushCall[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let changes: string[] = [];
      try {
        changes = (JSON.parse(raw) as { changes: string[] }).changes ?? [];
      } catch {
        changes = [];
      }
      const call: PushCall = { at: Date.now(), changes, raw, method: req.method ?? '', path: req.url ?? '', contentType: req.headers['content-type'] };
      calls.push(call);
      current(call, res, req);
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/push`,
    port,
    calls,
    tokens: () => calls.flatMap((c) => c.changes),
    seqs: () => calls.flatMap((c) => c.changes).map(seqOf),
    answer: (next) => { current = next; },
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}
