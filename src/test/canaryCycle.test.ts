/**
 * The canary over every route (U4, U5, U9, U13; R10): the whole life of a name and of an identity runs through the real
 * HTTP app while {@link captureOutput} collects the log, stdout, stderr and the error-report door. The markers are the
 * names, the identity id, the prefix that was sent, each reservation token, each receipt and the software signer's private
 * member, in the forms `markerForms` gives (plain, hex, base64, base64url, percent, JSON, and SHA-256 as hex, base64 and base64url).
 *
 * Then, over what was captured: no marker in any stream; no request line of a name or receipt route names a server, while
 * the lines of the other signed routes do; every request line has only the allowed keys; and the routes the app registers
 * are exactly the routes the cycle called, so a new route cannot be forgotten.
 *
 * It sees only what this process writes. The database's own log and the proxy's log are covered by the boot check
 * (`assertDatabaseKeepsNoHistory`) and by the runbook (R12), not here; the registry's memory is not read either.
 */
import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { identityBlock, identityUnblock } from '../admin/identityScripts.js';
import { namesReserved } from '../admin/nameScripts.js';
import { executeAdmin } from '../admin/runAdmin.js';
import { reissueCloseMain } from '../admin/reissueClose.js';
import { reissueIssueMain } from '../admin/reissueIssue.js';
import { forgeReceipt, lastRunSigner, openRun } from './reissueFixtures.js';
import { stats } from '../admin/statsScript.js';
import { startPush } from '../jobs/push.js';
import { log, logRequest } from '../lib/log.js';
import { RegistryError } from '../lib/errors.js';
import { newP256Jwk, publicOf } from './keys.js';
import { createSoftwareSigner } from '../lib/signer.js';
import { testApp, TEST_SIGNER_JWK, TEST_VAULT } from './app.js';
import { captureOutput, expectNoMarkers, type Captured } from './canary.js';
import { resetDb, testDb } from './db.js';
import { call, type Answer } from './http.js';
import { countingSigner, devPost, tokensWith } from './pushFixtures.js';
import { startFakePush, type FakePush } from './pushServer.js';
import { newPublicJwk } from './serverFixtures.js';
import { codeOf, seedSigningServer, sendSigned, tokenFor, type TestServer } from './signed.js';

beforeEach(() => resetDb());
afterAll(() => testDb.$disconnect());

/** The id of the server that makes every call of the cycle. The name and receipt routes must never show it in a log line. */
const SERVER_MARKER = 'canarysrv9';
const ALLOWED_KEYS = new Set(['requestId', 'route', 'status', 'code', 'ms', 'server', 'time', 'level', 'service']);
/** Routes with no signed caller: their lines never name a server. */
const PUBLIC_ROUTES = new Set(['/healthz', '/v1/info', '/.well-known/jwks.json', '/v1/servers']);
const isNameRoute = (route: string) => route.startsWith('/v1/names/') || route.startsWith('/v1/receipts/');

type Line = Record<string, unknown>;

/** The request lines in the captured log: the lines that carry a `route` (an error line carries the request id too, and an `err`). */
export function requestLines(captured: Captured): Line[] {
  return captured.logs
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Line)
    .filter((l) => typeof l.route === 'string' && typeof l.requestId === 'string');
}

/**
 * The routes an app registers, as `METHOD path`: its own routes and those of the routers it mounts. A method is part of a route: Express
 * gives `DELETE /v1/servers` its own handler, which the cycle must call before its output counts as checked.
 */
export function registeredRoutes(app: Express): string[] {
  const found = new Set<string>();
  const walk = (stack: unknown[]): void => {
    for (const layer of stack as { route?: { path: string; methods: Record<string, boolean> }; handle?: { stack?: unknown[] } }[]) {
      if (layer.route) {
        for (const [method, on] of Object.entries(layer.route.methods)) if (on) found.add(`${method.toUpperCase()} ${layer.route.path}`);
      }
      else if (layer.handle?.stack) walk(layer.handle.stack);
    }
  };
  // Express 4 keeps the app's router in `_router` (`app.router` is Express 5's and a warning here).
  walk((app as unknown as { _router: { stack: unknown[] } })._router.stack);
  return [...found].sort();
}

/**
 * A prefix is four characters of a random number: it can sit by chance inside another random value of a line (a request id,
 * a timestamp, a duration). For the prefix only, those fields are blanked before it is looked for.
 */
function withoutRandomFields(captured: Captured): Captured {
  const blank = captured.logs
    .split('\n')
    .map((l) => {
      if (l.trim() === '') return l;
      const line = JSON.parse(l) as Line;
      for (const k of ['requestId', 'time', 'ms', 'status']) delete line[k];
      return JSON.stringify(line);
    })
    .join('\n');
  return { ...captured, logs: blank };
}

/** Every assertion of the canary over one captured cycle; throws on the first that fails. */
export function expectCleanCycle(captured: Captured, markers: string[], prefixMarkers: string[] = []): void {
  expectNoMarkers(captured, markers);
  if (prefixMarkers.length > 0) expectNoMarkers(withoutRandomFields(captured), prefixMarkers);
  for (const line of requestLines(captured)) {
    const route = String(line.route);
    const keys = Object.keys(line);
    const extra = keys.filter((k) => !ALLOWED_KEYS.has(k));
    if (extra.length > 0) throw new Error(`canary: a request line of ${route} has keys beyond the allowed ones: ${extra.join(', ')}`);
    if (isNameRoute(route) && JSON.stringify(line).includes(SERVER_MARKER)) throw new Error(`canary: a request line of the name route ${route} names a server`);
    if (isNameRoute(route) && 'server' in line) throw new Error(`canary: a request line of the name route ${route} has a server key`);
    if (!isNameRoute(route) && !PUBLIC_ROUTES.has(route) && route !== 'unmatched' && line.code === 'OK' && line.server !== SERVER_MARKER) {
      throw new Error(`canary: a request line of the signed route ${route} does not name the calling server`);
    }
  }
}

/** Everything the cycle did, and the markers it made along the way. */
async function runCycle(app: Express, push: FakePush) {
  const markers: string[] = [
    'canary-handle-one',
    'canary-handle-two',
    'canary-org.example',
    // The names the cycle reserves and does not finish (a release, a refused confirm) are markers too.
    'canary-spare',
    'canary-third',
    // An invalid name, an unknown token and a bad receipt: values a caller sent that failed, which the registry must not log either.
    'Canary Bad Name',
    'canaryunknowntokencanaryunknowntokencanary1',
    'canary-bad-receipt-string',
    'canary-internal-marker',
    TEST_SIGNER_JWK.d as string,
  ];
  const prefixMarkers: string[] = [];
  const server = await seedSigningServer(SERVER_MARKER, 'joined');
  const other = await seedSigningServer('canaryother', 'joined');
  await testDb.server.update({ where: { id: SERVER_MARKER }, data: { canSuspend: true, pushUrl: push.url } });
  await testDb.server.update({ where: { id: 'canaryother' }, data: { pushUrl: push.url } });
  await testDb.$executeRaw`UPDATE feed_state SET prefix_length = 4 WHERE id = 1`;
  // The registry's own receipt key is a known key, so a rename's old receipt verifies (the boot has put it there).
  const registrySigner = await createSoftwareSigner(TEST_SIGNER_JWK);
  await testDb.registryKey.create({ data: { kid: registrySigner.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });

  /** Every `METHOD path` the cycle sends (the query string left off), to compare with the routes the app registers. */
  const called = new Set<string>();
  const record = (method: string, path: string): void => void called.add(`${method} ${path.split('?')[0]}`);

  const post = async (who: TestServer, path: string, body: unknown, over: { app?: Express } = {}) => {
    record('POST', path);
    const text = JSON.stringify(body);
    return sendSigned(over.app ?? app, path, text, await tokenFor(who, path, text));
  };
  const get = async (who: TestServer, path: string) => {
    record('GET', path);
    return call(app, 'GET', path, { headers: { authorization: `Amalit-Server ${await tokenFor(who, path, '', { method: 'GET' })}` } });
  };
  const json = (a: { text: string }) => JSON.parse(a.text) as Record<string, any>;
  const expectCode = (a: Answer, code: string) => expect(codeOf(a)).toBe(code);

  const counting = await countingSigner();
  const tokens = await tokensWith(counting);

  const captured = await captureOutput(async () => {
    const pushing = startPush({ db: testDb, tokens, databaseUrl: process.env.DATABASE_URL, intervalMs: 10_000, failFlagHours: 24, maxInFlight: 8, post: devPost(2000), backoff: { baseMs: 40, capMs: 160 } });
    try {
      // 1. check, reserve, confirm, commit.
      expect((await post(server, '/v1/names/check', { names: ['canary-handle-one'] })).status).toBe(200);
      const reserved = json(await post(server, '/v1/names/reserve', { name: 'canary-handle-one' }));
      markers.push(reserved.reservation);
      const confirmed = json(await post(server, '/v1/names/confirm', { reservation: reserved.reservation, kind: 'user' }));
      const id = confirmed.id as string;
      markers.push(id);
      prefixMarkers.push(id.slice(0, 4));
      const committed = json(await post(server, '/v1/names/commit', { reservation: reserved.reservation }));
      markers.push(committed.receipt);

      // 2. rename it: reserve, confirm with the receipt, commit.
      const second = json(await post(server, '/v1/names/reserve', { name: 'canary-handle-two' }));
      markers.push(second.reservation);
      const renamed = await post(server, '/v1/names/confirm', { reservation: second.reservation, kind: 'user', previousReceipt: committed.receipt });
      expect(renamed.status).toBe(200);
      const renamedReceipt = json(await post(server, '/v1/names/commit', { reservation: second.reservation })).receipt as string;
      markers.push(renamedReceipt);

      // 3. an org claim.
      const org = json(await post(server, '/v1/names/reserve', { name: 'canary-org.example' }));
      markers.push(org.reservation);
      expect((await post(server, '/v1/names/confirm', { reservation: org.reservation, kind: 'org' })).status).toBe(200);
      const orgReceipt = json(await post(server, '/v1/names/commit', { reservation: org.reservation })).receipt as string;
      markers.push(orgReceipt);

      // A reservation that is released.
      const spare = json(await post(server, '/v1/names/reserve', { name: 'canary-spare' }));
      markers.push(spare.reservation);
      expect((await post(server, '/v1/names/release', { reservation: spare.reservation })).status).toBe(204);

      // 4. one failing call of each kind.
      expectCode(await post(server, '/v1/names/reserve', { name: 'canary-handle-two' }), 'NAME_TAKEN');
      expectCode(await post(server, '/v1/names/reserve', { name: 'Canary Bad Name' }), 'NAME_INVALID');
      expectCode(await post(server, '/v1/names/commit', { reservation: 'canaryunknowntokencanaryunknowntokencanary1' }), 'RESERVATION_NOT_FOUND');
      // R14a: the reissue route, outside a run, with the receipt of a name and a name in its body.
      expectCode(await post(server, '/v1/receipts/reissue', { held: [renamedReceipt], gone: ['canary-handle-two'] }), 'REISSUE_CLOSED');
      // R15: the rehome route, outside a run, with the receipt of a name in its body.
      expectCode(await post(server, '/v1/receipts/rehome', { receipt: renamedReceipt, hops: [renamedReceipt], storedAt: new Date().toISOString() }), 'REHOME_CLOSED');
      const third = json(await post(server, '/v1/names/reserve', { name: 'canary-third' }));
      markers.push(third.reservation);
      expectCode(await post(server, '/v1/names/confirm', { reservation: third.reservation, kind: 'user', previousReceipt: 'canary-bad-receipt-string' }), 'RECEIPT_INVALID');
      // NOT_HOLDER: another server renames the name this receipt belongs to.
      expectCode(await post(other, '/v1/names/confirm', { reservation: third.reservation, kind: 'user', previousReceipt: renamedReceipt }), 'NOT_HOLDER');
      // A bad signature: a token signed for another path. A replayed request: the same token twice.
      const body = JSON.stringify({ names: ['canary-handle-two'] });
      record('POST', '/v1/names/check');
      expectCode(await sendSigned(app, '/v1/names/check', body, await tokenFor(server, '/v1/names/other', body)), 'REQUEST_SIGNATURE_INVALID');
      const replayed = await tokenFor(server, '/v1/names/check', body);
      expect((await sendSigned(app, '/v1/names/check', body, replayed)).status).toBe(200);
      expectCode(await sendSigned(app, '/v1/names/check', body, replayed), 'REQUEST_REPLAYED');

      // 5. suspend the id, wait for the push, read the feed, ask by prefix, unsuspend.
      expect((await post(server, '/v1/identities/suspend', { id })).status).toBe(200);
      const deadline = Date.now() + 15_000;
      while (push.tokens().length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(push.tokens().length).toBeGreaterThan(0);
      // What the push sent is a secret of the same kind: each token whole, and its signature part on its own.
      for (const token of push.tokens()) markers.push(token, token.split('.')[2] ?? token);
      expect((await get(server, '/v1/identities/changes?since=0')).status).toBe(200);
      const byPrefix = await post(server, '/v1/identities/suspended', { prefix: id.slice(0, 4) });
      expect(byPrefix.status).toBe(200);
      expect((await post(server, '/v1/identities/unsuspend', { id })).status).toBe(200);

      // The server's own keys: add one, retire it.
      const added = await post(server, '/v1/server/keys', { publicJwk: newPublicJwk() });
      expect(added.status).toBe(200);
      const retired = await post(server, '/v1/server/keys/retire', { kid: json(added).kid });
      expect(retired.status).toBe(204);

      // 6. the operator's scripts. Their one printed line is part of what leaves the process.
      const env = { DATABASE_URL: process.env.DATABASE_URL, OPERATOR: 'canary-op' };
      const scripts: [Parameters<typeof executeAdmin>[0], string[]][] = [
        [identityBlock, ['--id', id, '--as', 'suspended']],
        [identityUnblock, ['--id', id]],
        [stats, []],
        [namesReserved, []],
      ];
      for (const [main, argv] of scripts) {
        const out = await executeAdmin(main, argv, env);
        expect(out.code).toBe(0);
        process.stdout.write(`${out.line}\n${(out.more ?? []).join('\n')}\n`);
      }

      // 7. the public routes and the directory.
      expect((await get(server, '/v1/directory')).status).toBe(200);
      for (const path of ['/v1/servers', '/v1/info', '/.well-known/jwks.json', '/healthz']) {
        record('GET', path);
        expect((await call(app, 'GET', path)).status).toBe(200);
      }

      // 8. an internal error on a name route: the database throws an error whose message holds a marker.
      const failing = new Proxy(testDb, {
        get(target, prop) {
          if (prop === '$queryRaw') {
            return (strings: TemplateStringsArray, ...values: unknown[]) => {
              if (Array.isArray(strings) && strings.join('').includes('FROM handles')) throw new Error('canary-internal-marker');
              return (target.$queryRaw as (...a: unknown[]) => unknown)(strings, ...values);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const broken = await post(server, '/v1/names/check', { names: ['canary-handle-two'] }, { app: testApp({ db: failing as typeof testDb }) });
      expect(broken.status).toBe(500);
    } finally {
      await pushing.stop();
    }
  });
  return { captured, markers, prefixMarkers, called };
}

describe('the canary over a whole life of a name and an identity', () => {
  it('writes no name, no id, no prefix, no token, no receipt and no hash of one to any log, and keeps the calling server off the name routes', async () => {
    const push = await startFakePush();
    try {
      const app = testApp();
      const { captured, markers, prefixMarkers, called } = await runCycle(app, push);
      // The cycle really ran: the lines are there, and the routes the app registers are the routes the cycle called.
      const lines = requestLines(captured);
      expect(lines.length).toBeGreaterThan(30);
      expectCleanCycle(captured, markers, prefixMarkers);
      // The routes are compared as `METHOD path`: a new method on a path the cycle already calls is a new route, with its own handler.
      expect([...called].sort()).toEqual(registeredRoutes(app));
      // …and every route sent matched one: no request line of the cycle is an `unmatched` one except the refusals it provokes by design.
      expect(new Set(lines.map((l) => String(l.route)).filter((r) => r !== 'unmatched')).size).toBeGreaterThan(14);
    } finally {
      await push.close();
    }
  }, 60_000);

  it('the name route lines have no server and the signed route lines do (the cycle\'s lines, read directly)', async () => {
    const push = await startFakePush();
    try {
      const { captured } = await runCycle(testApp(), push);
      const lines = requestLines(captured);
      const onNames = lines.filter((l) => isNameRoute(String(l.route)));
      expect(onNames.length).toBeGreaterThan(15);
      for (const l of onNames) expect(l).not.toHaveProperty('server');
      for (const route of ['/v1/identities/suspend', '/v1/identities/unsuspend', '/v1/identities/changes', '/v1/identities/suspended', '/v1/directory', '/v1/server/keys', '/v1/server/keys/retire']) {
        const mine = lines.filter((l) => l.route === route && l.code === 'OK');
        expect(mine.length, route).toBeGreaterThan(0);
        for (const l of mine) expect(l.server, route).toBe(SERVER_MARKER);
      }
      for (const route of PUBLIC_ROUTES) for (const l of lines.filter((x) => x.route === route)) expect(l).not.toHaveProperty('server');
    } finally {
      await push.close();
    }
  }, 60_000);

  it('the registered routes are the eighteen of the app as METHOD path, and a new route or a new method on a called path fails the comparison', () => {
    const routes = registeredRoutes(testApp());
    expect(routes).toEqual([
      'GET /.well-known/jwks.json', 'GET /healthz', 'GET /v1/directory', 'GET /v1/identities/changes', 'GET /v1/info', 'GET /v1/servers',
      'POST /v1/identities/suspend', 'POST /v1/identities/suspended', 'POST /v1/identities/unsuspend', 'POST /v1/names/check', 'POST /v1/names/commit',
      'POST /v1/names/confirm', 'POST /v1/names/release', 'POST /v1/names/reserve', 'POST /v1/receipts/rehome', 'POST /v1/receipts/reissue', 'POST /v1/server/keys', 'POST /v1/server/keys/retire',
    ]);
    const withNew = registeredRoutes(testApp({ routes: (router) => router.get('/v1/canary-new', (_req, res) => void res.status(204).end()) }));
    expect(withNew).toContain('GET /v1/canary-new');
    // A second method on a path the cycle already calls: the comparison with the cycle's `METHOD path` set differs.
    const withMethod = registeredRoutes(testApp({ routes: (router) => router.delete('/v1/servers', (_req, res) => void res.status(204).end()) }));
    expect(withMethod).toContain('DELETE /v1/servers');
    expect(withMethod.filter((r) => r.endsWith(' /v1/servers'))).toEqual(['DELETE /v1/servers', 'GET /v1/servers']);
  });
});

/**
 * R14b (amalit-registry#22): a whole reissue (open, present, judge, issue, close) through the real route and the operator scripts, with marker
 * names and ids: no marker in any log line, and no server id on the route's lines. The `--list` output is the operator's terminal, which
 * `executeAdmin` returns and does not print; the canary checks that nothing of it reached a log.
 */
describe('the canary over a whole reissue', () => {
  it('leaves no marker in any log line, and no server id on the route\'s lines', async () => {
    const server = await seedSigningServer(SERVER_MARKER, 'joined');
    const other = await seedSigningServer('canaryother', 'joined');
    const registrySigner = await createSoftwareSigner(TEST_SIGNER_JWK);
    await testDb.registryKey.create({ data: { kid: registrySigner.kid, publicJwk: publicOf(TEST_SIGNER_JWK) as object, state: 'current' } });
    const markers: string[] = ['canary-reissue-one', 'canary-reissue-two', 'canary-reissue-org', 'canary-reissue-forged', TEST_SIGNER_JWK.d as string, SERVER_MARKER];
    const prefixMarkers: string[] = [];
    const json = (a: { text: string }) => JSON.parse(a.text) as Record<string, any>;
    const send = async (app: Express, who: TestServer, path: string, body: unknown) => {
      const text = JSON.stringify(body);
      return sendSigned(app, path, text, await tokenFor(who, path, text));
    };
    const env = { DATABASE_URL: process.env.DATABASE_URL };
    const closeKms = { keyArn: async (id: string) => `arn:k/${id}`, blobKeyArn: async () => 'arn:k/wrap', disable: async () => undefined, scheduleDeletion: async () => undefined };

    const captured = await captureOutput(async () => {
      const before = testApp();
      const claim = async (name: string, kind: 'user' | 'org') => {
        const reserved = json(await send(before, server, '/v1/names/reserve', { name }));
        markers.push(reserved.reservation);
        const confirmed = json(await send(before, server, '/v1/names/confirm', { reservation: reserved.reservation, kind }));
        if (confirmed.id) {
          markers.push(confirmed.id);
          prefixMarkers.push(String(confirmed.id).slice(0, 4));
        }
        const receipt = json(await send(before, server, '/v1/names/commit', { reservation: reserved.reservation })).receipt as string;
        markers.push(receipt);
        return { receipt, id: confirmed.id as string | undefined };
      };
      const one = await claim('canary-reissue-one', 'user');
      const two = await claim('canary-reissue-two', 'user');
      const org = await claim('canary-reissue-org', 'org');
      await openRun();
      const forged = await forgeReceipt({ name: 'canary-reissue-forged', server: SERVER_MARKER, sub: one.id! });
      markers.push(forged);

      expect((await send(before, server, '/v1/receipts/reissue', { held: [one.receipt, two.receipt, org.receipt, forged], done: true })).status).toBe(200);
      expect((await send(before, other, '/v1/receipts/reissue', { gone: ['canary-reissue-two'], done: true })).status).toBe(200);

      const issueMain = reissueIssueMain(() => TEST_VAULT);
      expect((await executeAdmin(issueMain, ['--actor', 'ops', '--judge'], env)).line).toBe('ok');
      expect((await executeAdmin(issueMain, ['--actor', 'ops', '--list'], env)).line).toBe('ok');
      expect((await executeAdmin(issueMain, ['--actor', 'ops', '--name', 'canary-reissue-two', '--server', SERVER_MARKER, '--decision', 'issue'], env)).line).toBe('ok');

      const after = testApp({ signer: lastRunSigner() });
      const issued = json(await send(after, server, '/v1/receipts/reissue', { held: [org.receipt, two.receipt, 'canary-bad-receipt-string'] }));
      expect(issued.held.map((h: { status: string }) => h.status)).toEqual(['issued', 'issued', 'refused']);
      for (const h of issued.held) if (h.receipt) markers.push(h.receipt);
      // A mismatch needs an active name since #144: another id for canary-reissue-one; the forged name, never active, is `invalid`.
      const otherId = await forgeReceipt({ name: 'canary-reissue-one', server: SERVER_MARKER, sub: 'f'.repeat(32) });
      markers.push(otherId);
      const linked = json(await send(after, other, '/v1/receipts/reissue', { linked: [org.receipt, otherId, forged], linkedDone: true }));
      expect(linked.linked.map((h: { status: string }) => h.status)).toEqual(['matches', 'review', 'invalid']);
      expect((await executeAdmin(issueMain, ['--actor', 'ops', '--server', 'canaryother', '--all-linked', '--decision', 'refuse'], env)).line).toBe('ok');
      expect((await send(after, server, '/v1/receipts/reissue', { linkedDone: true })).status).toBe(200);
      expect((await executeAdmin(reissueCloseMain(closeKms), ['--actor', 'ops', '--digest-kms-key-id', 'wrap', '--confirm', 'close'], env)).line).toBe('ok');
    });
    const lines = requestLines(captured).filter((l) => l.route === '/v1/receipts/reissue');
    expect(lines.length).toBe(5);
    expectCleanCycle(captured, markers, prefixMarkers);
    expect(await testDb.reissueNote.count()).toBe(0);
  }, 60_000);
});

/**
 * A check of the canary itself: each of these makes it fail. A name route that logs its body; a `RegistryError` given a message with
 * a name, then logged; `logRequest` called with the server on a name route.
 */
describe('the canary fails when the code leaks (a check of the check)', () => {
  const NAME = 'canary-leaky-handle';

  async function probe(route: (router: import('express').Router, signed: import('../app.js').SignedRoutes) => void): Promise<Captured> {
    const app = testApp({ routes: route });
    const server = await seedSigningServer(SERVER_MARKER, 'joined');
    const text = JSON.stringify({ name: NAME });
    return captureOutput(async () => {
      await sendSigned(app, '/v1/names/canary-probe', text, await tokenFor(server, '/v1/names/canary-probe', text));
    });
  }

  it('a clean probe passes, so the three below fail for their own reason', async () => {
    const captured = await probe((router, signed) => router.post('/v1/names/canary-probe', signed.requireServer(), (_req, res) => void res.status(204).end()));
    expect(requestLines(captured)).toHaveLength(1);
    expectCleanCycle(captured, [NAME]);
  });

  it('a route patched to log req.body fails the no-marker check', async () => {
    const captured = await probe((router, signed) =>
      router.post('/v1/names/canary-probe', signed.requireServer(), (req, res) => {
        log.info({ body: req.body as unknown });
        res.status(204).end();
      }));
    expect(() => expectCleanCycle(captured, [NAME])).toThrow(/marker #0 \(plain\) in logs/);
  });

  it('a RegistryError given a message with a name, then logged, fails it', async () => {
    const captured = await probe((router, signed) =>
      router.post('/v1/names/canary-probe', signed.requireServer(), (req, res) => {
        const err = new RegistryError('NAME_TAKEN');
        err.message = `taken: ${(req.body as { name: string }).name}`;
        log.warn(err.message);
        res.status(204).end();
      }));
    expect(() => expectCleanCycle(captured, [NAME])).toThrow(/marker #0 \(plain\) in logs/);
  });

  it('logRequest called with the server on a name route fails the server check', async () => {
    const captured = await probe((router, signed) =>
      router.post('/v1/names/canary-probe', signed.requireServer(), (_req, res) => {
        logRequest({ requestId: '0'.repeat(32), route: '/v1/names/canary-probe', status: 204, code: 'OK', ms: 1, server: SERVER_MARKER });
        res.status(204).end();
      }));
    expect(() => expectCleanCycle(captured, [NAME])).toThrow(/name route \/v1\/names\/canary-probe/);
  });

  it('a hash of the name in a line fails it too, and so does a request line with a key beyond the allowed ones', async () => {
    const hashed = await probe((router, signed) =>
      router.post('/v1/names/canary-probe', signed.requireServer(), (req, res) => {
        log.info({ h: createHash('sha256').update((req.body as { name: string }).name).digest('base64url') });
        res.status(204).end();
      }));
    expect(() => expectCleanCycle(hashed, [NAME])).toThrow(/sha256-base64url/);
    const extra: Captured = { logs: `${JSON.stringify({ level: 'info', time: 1, requestId: 'a', route: '/v1/info', status: 200, code: 'OK', ms: 1, ip: '1.2.3.4' })}\n`, stdout: '', stderr: '', reports: '' };
    expect(() => expectCleanCycle(extra, [])).toThrow(/keys beyond the allowed ones: ip/);
  });

  it('a signed route whose line does not name the caller fails it', () => {
    const line = { level: 'info', time: 1, requestId: 'a', route: '/v1/directory', status: 200, code: 'OK', ms: 1 };
    expect(() => expectCleanCycle({ logs: `${JSON.stringify(line)}\n`, stdout: '', stderr: '', reports: '' }, [])).toThrow(/does not name the calling server/);
  });

  it('the prefix is looked for with the random fields left out, so a request id that holds it by chance is not a leak', () => {
    const line = { level: 'info', time: 1, requestId: `${'ab12'}${'0'.repeat(28)}`, route: '/v1/info', status: 200, code: 'OK', ms: 1 };
    const captured: Captured = { logs: `${JSON.stringify(line)}\n`, stdout: '', stderr: '', reports: '' };
    expectCleanCycle(captured, [], ['ab12']);
    expect(() => expectCleanCycle({ ...captured, stdout: 'prefix ab12 sent' }, [], ['ab12'])).toThrow(/stdout/);
    // …while a full marker is looked for everywhere, request id included.
    expect(() => expectCleanCycle(captured, ['ab12'])).toThrow(/logs/);
  });

  it('keys made here are not reused: a fresh key per test', () => {
    expect(newP256Jwk().d).not.toBe(newP256Jwk().d);
  });
});
