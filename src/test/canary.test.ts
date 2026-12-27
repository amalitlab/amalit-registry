import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { reportError } from '../lib/errorReport.js';
import { log, serializeError, serializeErrorsIn } from '../lib/log.js';
import { testApp, testConfig } from './app.js';
import { captureOutput, expectNoMarkers, markerForms } from './canary.js';
import { resetDb, testDb } from './db.js';
import { call } from './http.js';
import { newP256Jwk, publicOf } from './keys.js';
import { createSigner } from '../lib/signer.js';
import { assertSignerIsCurrent } from '../lib/assertSignerIsCurrent.js';
import { signReceipt } from '../lib/receipt.js';

afterAll(() => testDb.$disconnect());

const MARKER = 'canary-handle-1';
const post = (path: string) => ({ method: 'POST', path, init: { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: MARKER }) } });

/** Posts {"name": MARKER} to a sample route and returns everything captured meanwhile. */
async function postTo(mount: NonNullable<Parameters<typeof testApp>[0]>['routes']) {
  const app = testApp({ routes: mount });
  const { method, path, init } = post('/test/sample');
  return captureOutput(async () => {
    await call(app, method, path, init);
  });
}

describe('markerForms', () => {
  it('is the marker and its SHA-256 as hex, base64 and base64url', () => {
    const digest = createHash('sha256').update(MARKER).digest();
    const forms = markerForms(MARKER);
    expect(forms).toContain(MARKER);
    expect(forms).toContain(digest.toString('hex'));
    expect(forms).toContain(digest.toString('base64url'));
    // base64 without its padding, so a line that dropped the '=' is still caught.
    expect(forms).toContain(digest.toString('base64').replace(/=+$/, ''));
  });
});

describe('markerForms, encodings of the marker itself (SECURITY F2)', () => {
  it('also has the marker as hex, base64, base64url, percent-encoded and JSON-escaped', () => {
    const odd = 'a "b"/c d';
    const forms = markerForms(odd);
    const raw = Buffer.from(odd, 'utf8');
    for (const form of [raw.toString('hex'), raw.toString('base64').replace(/=+$/, ''), raw.toString('base64url'), encodeURIComponent(odd), JSON.stringify(odd).slice(1, -1)]) {
      expect(forms).toContain(form);
    }
  });

  it('catches a marker that a line wrote JSON-escaped or percent-encoded', () => {
    const odd = 'a "b"/c d';
    expect(() => expectNoMarkers({ logs: JSON.stringify({ v: odd }), stdout: '', stderr: '', reports: '' }, [odd])).toThrow(/logs/);
    expect(() => expectNoMarkers({ logs: '', stdout: `/x?q=${encodeURIComponent(odd)}`, stderr: '', reports: '' }, [odd])).toThrow(/stdout/);
  });
});

describe('markerForms, each form on its own (#26 item 2, N4)', () => {
  // Chosen so that every form differs from every other: its base64 holds a '+' that base64url writes as '-'.
  const odd = 'a "b"/c d ~~~';
  const raw = Buffer.from(odd, 'utf8');
  const digest = createHash('sha256').update(odd).digest();
  // Each form computed here, independently of markerForms, with the label expectNoMarkers gives it.
  const EXPECTED: [string, string][] = [
    ['plain', odd],
    ['hex', raw.toString('hex')],
    ['base64', raw.toString('base64').replace(/=+$/, '')],
    ['base64url', raw.toString('base64url')],
    ['percent', encodeURIComponent(odd)],
    ['json', JSON.stringify(odd).slice(1, -1)],
    ['sha256-hex', digest.toString('hex')],
    ['sha256-base64', digest.toString('base64').replace(/=+$/, '')],
    ['sha256-base64url', digest.toString('base64url')],
  ];

  it('has the nine forms, in order', () => {
    expect(markerForms(odd)).toEqual(EXPECTED.map(([, form]) => form));
  });

  for (const [label, form] of EXPECTED) {
    it(`a stream holding only the ${label} form fails, naming ${label}`, () => {
      expect(() => expectNoMarkers({ logs: `x ${form} x`, stdout: '', stderr: '', reports: '' }, [odd])).toThrow(new RegExp(`\\(${label}\\) in logs`));
    });
  }
});

describe('the canary', () => {
  it('fails a route that logs its body', async () => {
    const captured = await postTo((router) => router.post('/test/sample', (req, res) => {
      log.info({ body: req.body as unknown });
      res.json({});
    }));
    expect(() => expectNoMarkers(captured, [MARKER])).toThrow(/logs/);
  });

  it('also sees a hash', async () => {
    const captured = await postTo((router) => router.post('/test/sample', (req, res) => {
      log.info({ h: createHash('sha256').update((req.body as { name: string }).name).digest('hex') });
      res.json({});
    }));
    expect(() => expectNoMarkers(captured, [MARKER])).toThrow(/logs/);
  });

  it('passes a clean route', async () => {
    const captured = await postTo((router) => router.post('/test/sample', (_req, res) => {
      res.json({});
    }));
    expect(captured.logs).toContain('"route":"/test/sample"'); // the capture saw the request line
    expectNoMarkers(captured, [MARKER]);
  });

  it('watches stderr', async () => {
    const captured = await postTo((router) => router.post('/test/sample', (req, res) => {
      console.error((req.body as { name: string }).name);
      res.json({});
    }));
    expect(() => expectNoMarkers(captured, [MARKER])).toThrow(/stderr/);
  });

  it('watches stdout', async () => {
    const captured = await postTo((router) => router.post('/test/sample', (req, res) => {
      process.stdout.write(`${(req.body as { name: string }).name}\n`);
      res.json({});
    }));
    expect(() => expectNoMarkers(captured, [MARKER])).toThrow(/stdout/);
  });

  it('reportError drops messages', async () => {
    const captured = await postTo((router) => router.post('/test/sample', (req, res) => {
      reportError(new Error((req.body as { name: string }).name));
      res.json({});
    }));
    expect(captured.reports).not.toBe(''); // the report was seen
    expectNoMarkers(captured, [MARKER]);
  });

  it('reportError drops a thrown value that is not an Error', async () => {
    const captured = await captureOutput(async () => {
      reportError(MARKER);
      reportError({ name: MARKER });
    });
    expect(captured.reports).not.toBe('');
    expectNoMarkers(captured, [MARKER]);
  });

  it('reportError and log.error drop a message line that looks like a stack frame (BLIND F1)', async () => {
    const captured = await captureOutput(async () => {
      reportError(new Error(`first\n    at ${MARKER} (file.js:1:1)`));
      log.error({ err: new Error(`first\n    at ${MARKER} (file.js:1:1)`) });
    });
    expect(captured.reports).toContain('"stack"'); // frames are still reported
    expectNoMarkers(captured, [MARKER]);
  });

  it('an error whose message changed after its stack was made keeps no frame (#26 item 1, N3)', async () => {
    const made = () => {
      const e = new Error(`first\n    at ${MARKER} (file.js:1:1)`);
      void e.stack; // V8 makes the stack text on first read: read it now, so it holds the original message
      e.message = 'other';
      return e;
    };
    expect(serializeError(made())).not.toHaveProperty('stack');
    const captured = await captureOutput(async () => {
      reportError(made());
      log.error({ err: made() });
    });
    expect(captured.reports).toContain('"name":"Error"'); // the report was made
    expect(captured.reports).not.toContain('"stack"');
    expectNoMarkers(captured, [MARKER]);
  });

  it('an Error under any key, at any depth, is written as name, code and frames (#26 item 3, LOCAL F1)', async () => {
    const withMeta = () => Object.assign(new Error(`message ${MARKER}`), { code: 'P2002', meta: { target: MARKER, modelName: 'Handle' } });
    const captured = await captureOutput(async () => {
      log.error({ cause: withMeta() });
      log.warn({ detail: { e: withMeta() } });
      log.info({ list: [withMeta()], deeper: { a: { b: { c: withMeta() } } } });
    });
    const lines = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toHaveLength(3);
    expect(lines[0]!.cause).toMatchObject({ name: 'Error', code: 'P2002' });
    expect(lines[1]!.detail).toMatchObject({ e: { name: 'Error', code: 'P2002' } });
    expect(captured.logs).not.toContain('"meta"');
    expectNoMarkers(captured, [MARKER]);
  });

  it('a cycle, a shared object, a deep value and a class instance leak no Error property (#27 QA F1, SECURITY F1, F2, N1)', async () => {
    const err = () => Object.assign(new Error('x'), { meta: MARKER });
    const cyclic: Record<string, unknown> = { name: 'cyc', err: err() };
    cyclic.self = cyclic;
    const shared = { err: err() };
    let deep: Record<string, unknown> = { err: err() };
    for (let i = 0; i < 12; i++) deep = { next: deep };
    class Wrapper { constructor(readonly inner: Error) {} }
    const captured = await captureOutput(async () => {
      log.info({ cyclic }, 'cycle');
      log.info({ one: shared, two: shared }, 'shared');
      log.info({ deep }, 'deep');
      log.info({ wrapped: new Wrapper(err()), at: new Date('2030-01-01T00:00:00Z') }, 'wrapper');
    });
    expectNoMarkers(captured, [MARKER]);
    const [cyc, sh, dp, wr] = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    expect(cyc!.cyclic).toMatchObject({ name: 'cyc', err: { name: 'Error' }, self: '[circular]' });
    expect(sh!.one).toEqual(sh!.two); // a shared object is walked each time it is reached, not cut as a cycle
    expect(sh!.two.err).toMatchObject({ name: 'Error' });
    expect(JSON.stringify(dp!.deep)).toContain('"[too deep]"');
    expect(wr!.wrapped).toMatchObject({ inner: { name: 'Error' } });
    expect(wr!.at).toBe('2030-01-01T00:00:00.000Z'); // a value with toJSON is left to it
  });

  it('an Error inside what a toJSON returns is serialized too (#28 item 1)', async () => {
    const err = () => Object.assign(new Error('x'), { meta: MARKER });
    const selfish = { toJSON(): unknown { return selfish; } };
    const captured = await captureOutput(async () => {
      log.info({ v: { toJSON: () => ({ e: err() }) } }, 'tojson');
      log.info({ v: { toJSON: () => { throw new Error(MARKER); } }, ok: 1 }, 'throws');
      log.info({ v: selfish, at: new Date('2030-01-01T00:00:00Z'), buf: Buffer.from('hi') }, 'kept');
    });
    expectNoMarkers(captured, [MARKER]);
    const [tj, th, kept] = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
    expect(tj!.v).toEqual({ e: expect.objectContaining({ name: 'Error' }) });
    expect(th).toMatchObject({ v: '[unserializable]', ok: 1, msg: 'throws' }); // the line still writes
    expect(kept).toMatchObject({ v: '[circular]', at: '2030-01-01T00:00:00.000Z', buf: { type: 'Buffer', data: [104, 105] } });
  });

  it('a line walks at most 10 000 values, then writes "[too many]" (#28 item 2)', async () => {
    let shared: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 5; level++) {
      const next: Record<string, unknown> = {};
      for (let k = 0; k < 10; k++) next[`k${k}`] = shared; // the same object ten times: 10^5 values unbounded
      shared = next;
    }
    const captured = await captureOutput(async () => {
      log.info({ shared }, 'fan');
    });
    expect(captured.logs).toContain('"[too many]"');
    expect(captured.logs.length).toBeLessThan(500_000);
    expect(JSON.parse(captured.logs.trim())).toMatchObject({ msg: 'fan' });
  });

  it('the bound is exactly 10 000 values (#31 QA F1)', () => {
    const at = (n: number) => JSON.stringify(serializeErrorsIn({ list: Array.from({ length: n }, (_, i) => i) }));
    expect(at(9_998)).not.toContain('[too many]'); // the line, its list and 9 998 items: 10 000 values
    expect(at(9_999)).toContain('"[too many]"');
    expect(JSON.parse(at(9_999)).list.at(-1)).toBe('[too many]');
  });

  it('a throwing getter or a Proxy writes "[unserializable]", and the line still writes (#31 QA F2)', async () => {
    const getter = { get secret(): string { throw new Error(MARKER); } };
    Object.defineProperty(getter, 'secret', { enumerable: true });
    const trap = new Proxy({}, { ownKeys: () => { throw new Error(MARKER); } });
    const captured = await captureOutput(async () => {
      log.info({ g: getter, p: trap, ok: 1 }, 'traps');
    });
    expectNoMarkers(captured, [MARKER]);
    expect(JSON.parse(captured.logs.trim())).toMatchObject({ g: '[unserializable]', p: '[unserializable]', ok: 1, msg: 'traps' });
  });

  it('a subclass of Date, Buffer, Map or Set is walked like any class (#31 SECURITY N1)', async () => {
    const err = () => Object.assign(new Error('x'), { meta: MARKER });
    class SneakyDate extends Date { override toJSON(): any { return { e: err() }; } }
    class SneakyMap extends Map<string, unknown> { toJSON(): unknown { return { e: err() }; } }
    const captured = await captureOutput(async () => {
      log.info({ d: new SneakyDate(0), m: new SneakyMap() }, 'subclasses');
    });
    expectNoMarkers(captured, [MARKER]);
    expect(JSON.parse(captured.logs.trim())).toMatchObject({ d: { e: { name: 'Error' } }, m: { e: { name: 'Error' } } });
  });

  it('an unreadable top-level fields object writes { fields: "[unserializable]" } and keeps msg (#32 item 1)', async () => {
    const trap = new Proxy({}, { ownKeys: () => { throw new Error(MARKER); } });
    const getter = Object.defineProperty({}, 'x', { enumerable: true, get: () => { throw new Error(MARKER); } });
    const captured = await captureOutput(async () => {
      log.info(trap, 'top-proxy');
      log.warn(getter, 'top-getter');
    });
    expectNoMarkers(captured, [MARKER]);
    const lines = captured.logs.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({ fields: '[unserializable]', msg: 'top-proxy', level: 'info' }),
      expect.objectContaining({ fields: '[unserializable]', msg: 'top-getter', level: 'warn' }),
    ]);
    for (const line of lines) expect(line).not.toHaveProperty('0');
  });

  it('a Date, Map, Set or Buffer with its own toJSON is walked (#32 item 2)', async () => {
    const err = () => Object.assign(new Error('x'), { meta: MARKER });
    const own = <T extends object>(v: T) => Object.assign(v, { toJSON: () => ({ e: err() }) });
    const captured = await captureOutput(async () => {
      log.info({ d: own(new Date(0)), m: own(new Map()), s: own(new Set()), b: own(Buffer.from('x')), plain: new Date(0) }, 'own');
    });
    expectNoMarkers(captured, [MARKER]);
    const line = JSON.parse(captured.logs.trim()) as Record<string, unknown>;
    for (const key of ['d', 'm', 's', 'b']) expect([key, line[key]]).toEqual([key, { e: expect.objectContaining({ name: 'Error' }) }]);
    expect(line.plain).toBe('1970-01-01T00:00:00.000Z'); // a kept prototype without its own toJSON stays as it was
  });

  it('names the stream and a label, never the marker', () => {
    let message = '';
    try {
      expectNoMarkers({ logs: '', stdout: '', stderr: `x ${MARKER} x`, reports: '' }, [MARKER]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/stderr/);
    expect(message).not.toContain(MARKER);
  });
});

describe('the signing key (#4)', () => {
  it('no private key appears in any log, and no receipt either', async () => {
    const jwk = newP256Jwk();
    const env = { NODE_ENV: 'test', SIGNER: 'software', SOFTWARE_SIGNER_JWK: JSON.stringify(jwk) };
    const config = testConfig(env);
    let receipt = '';
    const bodies: string[] = [];
    await resetDb();
    const captured = await captureOutput(async () => {
      const signer = await createSigner(config);
      await testDb.registryKey.create({ data: { kid: signer.kid, publicJwk: publicOf(jwk), state: 'current' } });
      await assertSignerIsCurrent(testDb, signer);
      receipt = await signReceipt(signer, config.publicUrl, { name: 'canary-name-1', kind: 'org', holder: { server: 'eu', kid: signer.kid } });
      for (const path of ['/.well-known/jwks.json', '/v1/info']) bodies.push((await call(testApp({ env }), 'GET', path)).text);
      log.info({ signer, config }, 'canary.objects');
    });
    expect(receipt.split('.')).toHaveLength(3);
    expectNoMarkers(captured, [jwk.d!, receipt, 'canary-name-1']);
    for (const body of bodies) for (const form of markerForms(jwk.d!)) expect(body).not.toContain(form);
  });
});
