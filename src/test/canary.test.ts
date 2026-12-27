import { createHash } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { reportError } from '../lib/errorReport.js';
import { log } from '../lib/log.js';
import { testApp } from './app.js';
import { captureOutput, expectNoMarkers, markerForms } from './canary.js';
import { testDb } from './db.js';
import { call } from './http.js';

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
      // The message changed after the stack was taken: the old one is still at the head of the stack.
      const changed = new Error(`    at ${MARKER} (file.js:1:1)\nsecond`);
      changed.message = 'other';
      reportError(changed);
    });
    expect(captured.reports).toContain('"stack"'); // frames are still reported
    expectNoMarkers(captured, [MARKER]);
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
