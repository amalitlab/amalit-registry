/** R8b (amalit-registry#14): the one outbound call. Ruth's P1 (where it may go) and P2 (the body is never read). */
import { afterEach, describe, expect, it } from 'vitest';
import { startFakePush, type FakePush } from '../test/pushServer.js';
import { postChanges } from './postChanges.js';

const open: FakePush[] = [];
const fake = async (answer?: Parameters<typeof startFakePush>[0]) => { const f = await startFakePush(answer); open.push(f); return f; };
afterEach(async () => { await Promise.all(open.splice(0).map((f) => f.close())); });

const DEV = { allowPrivate: true, timeoutMs: 2000 };
const PROD = { allowPrivate: false, timeoutMs: 2000 };

describe('postChanges, the call', () => {
  it('POSTs { changes: [...] } as JSON, in order, and a 204 is ok', async () => {
    const f = await fake();
    expect(await postChanges(f.url, ['a.b.c', 'd.e.f', 'g.h.i'], DEV)).toBe('ok');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ method: 'POST', path: '/push', contentType: 'application/json' });
    expect(JSON.parse(f.calls[0]!.raw)).toEqual({ changes: ['a.b.c', 'd.e.f', 'g.h.i'] });
  });

  it.each([200, 201, 202, 400, 401, 404, 500, 503])('only 204 is ok: %i is a refusal', async (status) => {
    const f = await fake((_c, res) => void res.writeHead(status).end('{"error":"CANARY-BODY"}'));
    expect(await postChanges(f.url, ['t'], DEV)).toBe('status');
  });

  it.each([301, 302, 307, 308])('a %i redirect is a failure and is not followed', async (status) => {
    const target = await fake();
    const f = await fake((_c, res) => void res.writeHead(status, { location: target.url }).end());
    expect(await postChanges(f.url, ['t'], DEV)).toBe('status');
    expect(target.calls).toHaveLength(0);
  });

  it('a server that never answers is a timeout, within the time asked', async () => {
    const f = await fake(() => undefined);
    const started = Date.now();
    expect(await postChanges(f.url, ['t'], { allowPrivate: true, timeoutMs: 300 })).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('headers and then a body that never ends: it returns at once, the body is not read (P2)', async () => {
    let socketClosed = false;
    const f = await fake((_c, res, req) => {
      res.writeHead(500);
      res.write('x');
      const timer = setInterval(() => res.write('x'.repeat(1024)), 20);
      req.socket.on('close', () => { socketClosed = true; clearInterval(timer); });
    });
    const started = Date.now();
    expect(await postChanges(f.url, ['t'], { allowPrivate: true, timeoutMs: 5000 })).toBe('status');
    expect(Date.now() - started).toBeLessThan(1500);
    await new Promise((r) => setTimeout(r, 200));
    expect(socketClosed).toBe(true); // the registry hung up: no socket is held by a body it will never read
  });

  it('a server that sends headers and then stalls does not hold the call past its timeout', async () => {
    const f = await fake((_c, res) => void res.writeHead(204, { 'transfer-encoding': 'chunked' }).flushHeaders());
    const started = Date.now();
    await postChanges(f.url, ['t'], { allowPrivate: true, timeoutMs: 400 });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('the result is a class and nothing else: no body, no url, no error text (U4, U5)', async () => {
    const f = await fake((_c, res) => void res.writeHead(500).end('CANARY-RESPONSE-BODY'));
    const result = await postChanges(f.url, ['t'], DEV);
    expect(JSON.stringify(result)).not.toContain('CANARY');
    expect(JSON.stringify(result)).not.toContain('127.0.0.1');
    expect(['ok', 'status', 'timeout', 'refused', 'network']).toContain(result);
  });

  it('a connection that is refused is a network failure', async () => {
    const f = await fake();
    const url = f.url;
    await f.close();
    open.length = 0;
    expect(await postChanges(url, ['t'], DEV)).toBe('network');
  });
});

describe('postChanges, where it may go (P1)', () => {
  it('with the setting off, a loopback address is refused and no request leaves', async () => {
    const f = await fake();
    expect(await postChanges(f.url, ['t'], PROD)).toBe('refused');
    expect(f.calls).toHaveLength(0);
  });

  it('a name that resolves to loopback is refused after resolution, and no request leaves', async () => {
    const f = await fake();
    expect(await postChanges(`http://localhost:${f.port}/push`, ['t'], PROD)).toBe('refused');
    expect(f.calls).toHaveLength(0);
  });

  it.each(['http://169.254.169.254/latest/meta-data', 'https://169.254.169.254/', 'https://10.1.2.3/push', 'https://192.168.0.1/', 'https://[::1]/push', 'https://[::ffff:127.0.0.1]/push', 'https://[fd00::1]/', 'https://100.64.0.1/', 'https://0.0.0.0/'])(
    'the literal %s is refused',
    async (url) => {
      const started = Date.now();
      expect(await postChanges(url, ['t'], PROD)).toBe('refused');
      expect(Date.now() - started).toBeLessThan(1000);
    },
  );

  it('the address is checked at every connection: a name is resolved again each time, and refused each time', async () => {
    let lookups = 0;
    const lookup = (_host: string, _opts: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => { lookups++; cb(null, [{ address: '127.0.0.1', family: 4 }]); };
    const f = await fake();
    const url = `https://rebind.example:${f.port}/push`;
    expect(await postChanges(url, ['t'], { ...PROD, lookup: lookup as never })).toBe('refused');
    expect(await postChanges(url, ['t'], { ...PROD, lookup: lookup as never })).toBe('refused');
    expect(lookups).toBe(2);
    expect(f.calls).toHaveLength(0);
  });

  it('a name that resolves to one allowed and one forbidden address is refused (all answers are checked)', async () => {
    const lookup = (_host: string, _opts: unknown, cb: (e: Error | null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }]);
    expect(await postChanges('https://mixed.example/push', ['t'], { ...PROD, lookup: lookup as never })).toBe('refused');
  });

  it('plain http is refused with the setting off, whatever it points at; https is the production scheme', async () => {
    expect(await postChanges('http://93.184.216.34/push', ['t'], PROD)).toBe('refused');
    expect(await postChanges('ftp://93.184.216.34/push', ['t'], DEV)).toBe('refused');
    expect(await postChanges('not a url', ['t'], DEV)).toBe('refused');
  });

  it('with the setting on (development and tests), loopback and http work', async () => {
    const f = await fake();
    expect(await postChanges(f.url, ['t'], DEV)).toBe('ok');
  });
});
