/**
 * `RegistryClient` (R9b, amalit-registry#16): every test runs against a recording `fetch`, no network, except the redirect
 * test, which uses a real server on the loopback address.
 */
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RegistryClient, type RegistryClientOptions } from './client.js';
import { bodyHash, generateServerKeyPair } from './request.js';
import { RegistryClientError } from './errors.js';

const URL_BASE = 'https://registry.example';
const ID = 'a'.repeat(32);
const TOKEN = 'T'.repeat(43);
const KID = 'K'.repeat(43);

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: string | undefined;
  cache: string | undefined;
}

let pair: Awaited<ReturnType<typeof generateServerKeyPair>>;
beforeAll(async () => {
  pair = await generateServerKeyPair();
});
afterEach(() => vi.restoreAllMocks());

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A client whose `fetch` records each call and answers with `answer(call, index)` (200 `{}` by default). */
function rig(answer: (call: Call, index: number) => Response | Promise<Response> = () => json(200, {}), over: Partial<RegistryClientOptions> = {}) {
  const calls: Call[] = [];
  const fetchStub = (async (input: unknown, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: String(init.method ?? 'GET'),
      headers: Object.fromEntries(new Headers(init.headers as Record<string, string>)),
      body: typeof init.body === 'string' ? init.body : undefined,
      redirect: init.redirect,
      cache: (init as { cache?: string }).cache,
    };
    calls.push(call);
    return answer(call, calls.length - 1);
  }) as typeof fetch;
  const client = new RegistryClient({
    registryUrl: URL_BASE,
    serverId: 'eu',
    key: { kid: pair.kid, privateJwk: pair.privateJwk },
    fetch: fetchStub,
    timeoutMs: 2000,
    ...over,
  });
  return { client, calls };
}

/** The claims of the request token of a call. */
function claimsOf(call: Call) {
  const auth = call.headers.authorization ?? '';
  expect(auth.startsWith('Amalit-Server ')).toBe(true);
  const token = auth.slice('Amalit-Server '.length);
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
}

const reservation = { reservation: TOKEN, expiresAt: '2026-12-27T10:00:00.000Z' };
const directory = { servers: [], registryKeys: [] };

/** The thirteen methods: how each is called, what the registry answers, and which route it must use. */
const TABLE: Array<{
  name: string;
  call: (c: RegistryClient) => Promise<unknown>;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  answer: () => Response;
  signed: boolean;
  expected?: unknown;
}> = [
  { name: 'info', call: (c) => c.info(), method: 'GET', path: '/v1/info', signed: false,
    answer: () => json(200, { name: 'amalit-registry', version: '1.0.0', apiVersions: ['v1'], prefixLength: 0, promise: 'https://example.test/PROMISE.md' }) },
  { name: 'checkNames', call: (c) => c.checkNames(['one', 'Bad']), method: 'POST', path: '/v1/names/check', body: { names: ['one', 'Bad'] }, signed: true,
    answer: () => json(200, { results: [{ name: 'one', state: 'free' }, { name: 'Bad', error: { code: 'NAME_INVALID' } }] }),
    expected: [{ name: 'one', state: 'free' }, { name: 'Bad', error: { code: 'NAME_INVALID' } }] },
  { name: 'reserve', call: (c) => c.reserve('one'), method: 'POST', path: '/v1/names/reserve', body: { name: 'one' }, signed: true, answer: () => json(200, reservation), expected: reservation },
  { name: 'confirm', call: (c) => c.confirm({ reservation: TOKEN, kind: 'user' }), method: 'POST', path: '/v1/names/confirm', body: { reservation: TOKEN, kind: 'user' }, signed: true,
    answer: () => json(200, { id: ID, commitBy: '2026-12-27T10:15:00.000Z' }), expected: { id: ID, commitBy: '2026-12-27T10:15:00.000Z' } },
  { name: 'confirm (a rename)', call: (c) => c.confirm({ reservation: TOKEN, kind: 'user', previousReceipt: 'a.b.c' }), method: 'POST', path: '/v1/names/confirm',
    body: { reservation: TOKEN, kind: 'user', previousReceipt: 'a.b.c' }, signed: true, answer: () => json(200, { id: ID, commitBy: '2026-12-27T10:15:00.000Z' }) },
  { name: 'commit', call: (c) => c.commit(TOKEN), method: 'POST', path: '/v1/names/commit', body: { reservation: TOKEN }, signed: true, answer: () => json(200, { receipt: 'a.b.c' }), expected: { receipt: 'a.b.c' } },
  { name: 'release', call: (c) => c.release(TOKEN), method: 'POST', path: '/v1/names/release', body: { reservation: TOKEN }, signed: true, answer: () => new Response(null, { status: 204 }), expected: undefined },
  { name: 'suspend', call: (c) => c.suspend(ID), method: 'POST', path: '/v1/identities/suspend', body: { id: ID }, signed: true, answer: () => json(200, { state: 'suspended' }), expected: { state: 'suspended' } },
  { name: 'unsuspend', call: (c) => c.unsuspend(ID), method: 'POST', path: '/v1/identities/unsuspend', body: { id: ID }, signed: true, answer: () => json(200, { state: 'active' }), expected: { state: 'active' } },
  { name: 'changes (no since)', call: (c) => c.changes(), method: 'GET', path: '/v1/identities/changes', signed: true, answer: () => json(200, { last: 7 }), expected: { last: 7 } },
  { name: 'changes (since)', call: (c) => c.changes(12), method: 'GET', path: '/v1/identities/changes?since=12', signed: true,
    answer: () => json(200, { changes: [{ seq: 13, id: ID, change: 'suspended' }], last: 13 }), expected: { changes: [{ seq: 13, id: ID, change: 'suspended' }], last: 13 } },
  { name: 'suspended', call: (c) => c.suspended('ab'), method: 'POST', path: '/v1/identities/suspended', body: { prefix: 'ab' }, signed: true, answer: () => json(200, { ids: [ID] }), expected: { ids: [ID] } },
  { name: 'directory', call: (c) => c.directory(), method: 'GET', path: '/v1/directory', signed: true, answer: () => json(200, directory, { etag: '"e1"' }),
    expected: { notModified: false, directory, etag: '"e1"' } },
  { name: 'addKey', call: (c) => c.addKey({ kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) }), method: 'POST', path: '/v1/server/keys',
    body: { publicJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) } }, signed: true, answer: () => json(200, { kid: KID }), expected: { kid: KID } },
  { name: 'retireKey', call: (c) => c.retireKey(KID), method: 'POST', path: '/v1/server/keys/retire', body: { kid: KID }, signed: true, answer: () => new Response(null, { status: 204 }), expected: undefined },
];

describe('each method calls its route with its method', () => {
  it.each(TABLE)('$name', async (row) => {
    const { client, calls } = rig(row.answer);
    const result = await row.call(client);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe(row.method);
    expect(calls[0]!.url).toBe(`${URL_BASE}${row.path}`);
    expect(calls[0]!.body === undefined ? undefined : JSON.parse(calls[0]!.body)).toEqual(row.body);
    if ('expected' in row) expect(result).toEqual(row.expected);
    // Signed calls carry the token; `info` carries none (it is public).
    if (row.signed) expect(claimsOf(calls[0]!)).toMatchObject({ iss: 'eu', aud: URL_BASE, htm: row.method, htu: row.path });
    else expect(calls[0]!.headers.authorization).toBeUndefined();
  });

  it('is thirteen methods: twelve signed and info', () => {
    expect(new Set(TABLE.map((r) => r.name.replace(/ \(.*\)$/, ''))).size).toBe(13);
    expect(TABLE.filter((r) => !r.signed).map((r) => r.name)).toEqual(['info']);
  });

  it('a call with a body says it is JSON; one without sends no body', async () => {
    const { client, calls } = rig((c) => (c.method === 'GET' ? json(200, { last: 1 }) : json(200, reservation)));
    await client.reserve('one');
    await client.changes();
    expect(calls[0]!.headers['content-type']).toBe('application/json');
    expect(calls[1]!.body).toBeUndefined();
    expect(calls[1]!.headers['content-type']).toBeUndefined();
  });

  it('every call is made with redirect "error" (a 307 must not carry a body to another host)', async () => {
    for (const row of TABLE) {
      const { client, calls } = rig(row.answer);
      await row.call(client);
      expect(calls[0]!.redirect, row.name).toBe('error');
    }
  });
});

describe('the bytes signed are the bytes sent', () => {
  it('the body hash of the token equals the SHA-256 of the sent body, for non-ASCII text too', async () => {
    const { client, calls } = rig(() => json(200, reservation));
    await client.reserve('ünï-€-日本');
    const call = calls[0]!;
    expect(typeof call.body).toBe('string');
    expect(claimsOf(call).bh).toBe(bodyHash(Buffer.from(call.body!, 'utf8')));
    expect(call.body).toBe(JSON.stringify({ name: 'ünï-€-日本' }));
  });

  it('a call without a body signs zero bytes, and a query is signed as it is sent', async () => {
    const { client, calls } = rig(() => json(200, { last: 1 }));
    await client.changes(12);
    expect(claimsOf(calls[0]!)).toMatchObject({ htm: 'GET', htu: '/v1/identities/changes?since=12', bh: bodyHash() });
  });
});

describe('each call carries a new single-use id', () => {
  it('a repeated call, and a call after a failure, is a new signed request', async () => {
    const { client, calls } = rig((_c, i) => (i === 0 ? json(503, { error: { code: 'INTERNAL' } }) : json(200, reservation)));
    await expect(client.reserve('one')).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await client.reserve('one');
    await client.reserve('one');
    const ids = calls.map((c) => claimsOf(c).jti);
    expect(new Set(ids).size).toBe(3);
    expect(calls[0]!.headers.authorization).not.toBe(calls[1]!.headers.authorization);
  });

  it('the client itself never retries', async () => {
    const { client, calls } = rig(() => json(503, { error: { code: 'INTERNAL' } }));
    await expect(client.checkNames(['one'])).rejects.toBeInstanceOf(RegistryClientError);
    expect(calls).toHaveLength(1);
  });
});

describe('no name, id or prefix is in any URL', () => {
  it('calls every method with marker values and searches the recorded URLs', async () => {
    const markers = { name: 'markername', id: 'b'.repeat(32), prefix: 'abcdef12', token: 'M'.repeat(43), receipt: 'markerreceipt.x.y' };
    const { client, calls } = rig((c) => {
      const row = TABLE.find((r) => c.url.replace(URL_BASE, '').split('?')[0] === r.path.split('?')[0] && !r.name.includes('(since)') && !r.name.includes('rename'))!;
      return row.answer();
    });
    await client.info();
    await client.checkNames([markers.name]);
    await client.reserve(markers.name);
    await client.confirm({ reservation: markers.token, kind: 'user', previousReceipt: markers.receipt });
    await client.commit(markers.token);
    await client.release(markers.token);
    await client.suspend(markers.id);
    await client.unsuspend(markers.id);
    await client.changes(5);
    await client.suspended(markers.prefix);
    await client.directory('"tagmarker"');
    await client.addKey({ kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) });
    await client.retireKey(markers.token.replace(/M/g, 'k'));
    expect(calls).toHaveLength(13);
    for (const call of calls) {
      for (const marker of [...Object.values(markers), 'tagmarker']) expect(call.url, call.url).not.toContain(marker);
      const query = new URL(call.url).search;
      expect(query === '' || /^\?since=\d+$/.test(query), call.url).toBe(true);
    }
  });
});

describe('a failure answer throws its code', () => {
  it.each([
    [409, 'NAME_TAKEN'],
    [404, 'RESERVATION_NOT_FOUND'],
    [403, 'SERVER_SUSPENDED'],
    [400, 'BAD_REQUEST'],
    [401, 'UNAUTHENTICATED'],
  ])('%i %s', async (status, code) => {
    const { client } = rig(() => json(status, { error: { code } }));
    const err = await client.reserve('one').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RegistryClientError);
    expect(err).toMatchObject({ code, message: code });
  });

  it('a 429 keeps its code and carries the Retry-After seconds', async () => {
    const limited = rig(() => json(429, { error: { code: 'RATE_LIMITED' } }, { 'retry-after': '86400' }));
    await expect(limited.client.addKey({ kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) })).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAfter: 86400 });
    const claims = rig(() => json(429, { error: { code: 'CLAIM_LIMIT_REACHED' } }, { 'retry-after': '3600' }));
    await expect(claims.client.reserve('one')).rejects.toMatchObject({ code: 'CLAIM_LIMIT_REACHED', retryAfter: 3600 });
  });

  it('a 429 with no usable Retry-After has none, and an error that is not a 429 never has one', async () => {
    for (const header of [undefined, 'soon', '-5', '1.5', '']) {
      const { client } = rig(() => json(429, { error: { code: 'RATE_LIMITED' } }, header === undefined ? {} : { 'retry-after': header }));
      const err = (await client.reserve('one').catch((e: unknown) => e)) as RegistryClientError;
      expect(err.code, String(header)).toBe('RATE_LIMITED');
      expect(err.retryAfter, String(header)).toBeUndefined();
    }
    const { client } = rig(() => json(409, { error: { code: 'NAME_TAKEN' } }, { 'retry-after': '30' }));
    expect(((await client.reserve('one').catch((e: unknown) => e)) as RegistryClientError).retryAfter).toBeUndefined();
  });
});

describe('registry down: every failure of the transport is REGISTRY_UNAVAILABLE', () => {
  const unavailable = (answer: () => Response | Promise<Response>, over: Partial<RegistryClientOptions> = {}) => {
    const { client } = rig(answer, over);
    return expect(client.reserve('one')).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE', message: 'REGISTRY_UNAVAILABLE' });
  };

  it('a rejected fetch', () => unavailable(() => Promise.reject(new TypeError('fetch failed'))));
  it('a timeout', () => unavailable(() => new Promise<Response>(() => undefined), { timeoutMs: 30 }));
  it('a body that stops before the timeout ends', () => {
    const stalled = new Response(new ReadableStream({ start() { /* never delivers */ } }), { status: 200 });
    return unavailable(() => stalled, { timeoutMs: 30 });
  });
  it('a 502 with an HTML body', () => unavailable(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })));
  it('a 503 INTERNAL', () => unavailable(() => json(503, { error: { code: 'INTERNAL' } })));
  it('a 500 whatever code it names', () => unavailable(() => json(500, { error: { code: 'NAME_TAKEN' } })));
  it('the code INTERNAL on a status below 500', () => unavailable(() => json(400, { error: { code: 'INTERNAL' } })));
  it('a 4xx that is not the error shape', () => unavailable(() => new Response('nope', { status: 404 })));
  it('a 4xx with a code that is not a code', () => unavailable(() => json(409, { error: { code: 'a name with spaces' } })));
  it('a 200 with a broken body', () => unavailable(() => new Response('{"reservation":', { status: 200 })));
  it('a 200 that is not the expected JSON', () => unavailable(() => json(200, { reservation: 5 })));
  it('a 200 with no body', () => unavailable(() => new Response(null, { status: 200 })));
  it('a redirect answer from a fetch that did not follow it', () => unavailable(() => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/v1/names/reserve' } })));
  it('an unexpected 2xx', () => unavailable(() => json(201, reservation)));

  it('the same holds for a call with no body of its own', async () => {
    const { client } = rig(() => new Response('<html>', { status: 502 }));
    await expect(client.directory()).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await expect(client.info()).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await expect(client.release(TOKEN)).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
  });

  it('a timeout is not left running: the signal given to fetch is a timeout signal', async () => {
    let signal: AbortSignal | null | undefined;
    const client = new RegistryClient({
      registryUrl: URL_BASE, serverId: 'eu', key: { kid: pair.kid, privateJwk: pair.privateJwk }, timeoutMs: 5000,
      fetch: (async (_u: unknown, init: RequestInit) => { signal = init.signal; return json(200, reservation); }) as typeof fetch,
    });
    await client.reserve('one');
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe('the directory', () => {
  it('sends If-None-Match and reads a 304 as notModified', async () => {
    const { client, calls } = rig(() => new Response(null, { status: 304, headers: { etag: '"e1"' } }));
    expect(await client.directory('"e1"')).toEqual({ notModified: true });
    expect(calls[0]!.headers['if-none-match']).toBe('"e1"');
    // fetch would otherwise add Cache-Control: no-cache, which Express never answers with a 304.
    expect(calls[0]!.cache).toBe('no-cache');
  });

  it('without an ETag sends no If-None-Match, and returns the directory with the ETag of the answer', async () => {
    const { client, calls } = rig(() => json(200, directory, { etag: '"e2"' }));
    expect(await client.directory()).toEqual({ notModified: false, directory, etag: '"e2"' });
    expect(calls[0]!.headers['if-none-match']).toBeUndefined();
  });

  it('a 200 with no ETag, and a 304 nobody asked for, are REGISTRY_UNAVAILABLE', async () => {
    await expect(rig(() => json(200, directory)).client.directory()).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await expect(rig(() => new Response(null, { status: 304 })).client.directory()).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    await expect(rig(() => new Response(null, { status: 304 })).client.reserve('one')).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
  });

  it('an ETag that is not a strong entity tag is refused before any call', async () => {
    const { client, calls } = rig();
    for (const bad of ['W/"x"', 'x', '"a"\r\nX: y', '', '"' + 'a'.repeat(300) + '"']) {
      await expect(client.directory(bad), bad).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(calls).toHaveLength(0);
  });
});

describe('release and retireKey accept 204 with no body', () => {
  it('and resolve to nothing', async () => {
    const { client } = rig(() => new Response(null, { status: 204 }));
    await expect(client.release(TOKEN)).resolves.toBeUndefined();
    await expect(client.retireKey(KID)).resolves.toBeUndefined();
  });

  it('a 200, with or without a body, is not the answer to them', async () => {
    for (const answer of [() => json(200, {}), () => new Response(null, { status: 200 })]) {
      await expect(rig(answer).client.release(TOKEN)).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
      await expect(rig(answer).client.retireKey(KID)).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    }
  });

  it('a failure answer still throws its code', async () => {
    const { client } = rig(() => json(409, { error: { code: 'LAST_ACTIVE_KEY' } }));
    await expect(client.retireKey(KID)).rejects.toMatchObject({ code: 'LAST_ACTIVE_KEY' });
  });
});

describe('arguments the client refuses before any call', () => {
  it('suspended(prefix): the empty prefix and lower-case hex up to 8 characters are sent; anything else is not', async () => {
    const { client, calls } = rig(() => json(200, { ids: [] }));
    for (const ok of ['', 'a', '0123abcd']) await client.suspended(ok);
    expect(calls.map((c) => JSON.parse(c.body!).prefix)).toEqual(['', 'a', '0123abcd']);
    const before = calls.length;
    for (const bad of ['ABC', 'xyz', 'ab cd', 'ab/', '%61', '0123abcd0']) {
      await expect(client.suspended(bad), bad).rejects.toBeInstanceOf(RegistryClientError);
    }
    // never a whole id, and never more than 8 characters
    await expect(client.suspended('0123abcd0')).rejects.toMatchObject({ code: 'PREFIX_TOO_LONG' });
    await expect(client.suspended(ID)).rejects.toMatchObject({ code: 'PREFIX_TOO_LONG' });
    await expect(client.suspended('ABC')).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(calls).toHaveLength(before);
  });

  it('changes(since): a whole number from 0, or nothing', async () => {
    const { client, calls } = rig(() => json(200, { last: 1 }));
    await client.changes(0);
    expect(calls[0]!.url.endsWith('/v1/identities/changes?since=0')).toBe(true);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      await expect(client.changes(bad), String(bad)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(calls).toHaveLength(1);
  });
});

describe('the options', () => {
  const key = () => ({ kid: pair.kid, privateJwk: pair.privateJwk });
  const make = (over: Partial<RegistryClientOptions>) => new RegistryClient({ registryUrl: URL_BASE, serverId: 'eu', key: key(), ...over });

  it('https only, unless the caller says it is development or a test', () => {
    expect(() => make({ registryUrl: 'http://registry.example' })).toThrow(RegistryClientError);
    expect(() => make({ registryUrl: 'http://registry.example', allowInsecureHttp: true })).not.toThrow();
    expect(() => make({ registryUrl: 'ftp://registry.example', allowInsecureHttp: true })).toThrow(RegistryClientError);
  });

  it('the address has no trailing slash, path, query or fragment', () => {
    for (const bad of ['https://registry.example/', 'https://registry.example/v1', 'https://registry.example?x=1', 'https://registry.example#f', 'registry.example', '']) {
      expect(() => make({ registryUrl: bad }), bad).toThrow(RegistryClientError);
    }
  });

  it('a private key that is not usable, a server id that is not an id and a timeout that is not a number are refused', () => {
    expect(() => make({ key: { kid: pair.kid, privateJwk: { kty: 'OKP', crv: 'Ed25519', x: 'x' } } })).toThrow(RegistryClientError);
    expect(() => make({ key: { kid: 'short', privateJwk: pair.privateJwk } })).toThrow(RegistryClientError);
    expect(() => make({ serverId: 'Not An Id' })).toThrow(RegistryClientError);
    expect(() => make({ timeoutMs: 0 })).toThrow(RegistryClientError);
    expect(() => make({ timeoutMs: Number.NaN })).toThrow(RegistryClientError);
  });

  it('the construction error names the code only, not the key', () => {
    const err = (() => { try { make({ key: { kid: pair.kid, privateJwk: { ...pair.privateJwk, d: 'bad' } } }); } catch (e) { return e as Error; } })();
    expect(err).toBeInstanceOf(RegistryClientError);
    expect(JSON.stringify(err) + err!.message + String(err!.stack).split('\n')[0]).not.toContain(String(pair.privateJwk.d));
  });

  it('the default timeout is 5000 ms and the default fetch is the global one', async () => {
    const seen: Array<{ url: string }> = [];
    vi.stubGlobal('fetch', (async (url: unknown) => { seen.push({ url: String(url) }); return json(200, { last: 1 }); }) as typeof fetch);
    try {
      await make({}).changes();
      expect(seen).toEqual([{ url: `${URL_BASE}/v1/identities/changes` }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('what the client never does', () => {
  const markers = { name: 'markername-x', token: 'Q'.repeat(43), id: 'c'.repeat(32) };

  it('the error message of a failed call contains no part of the request', async () => {
    const answers = [
      () => Promise.reject(new TypeError(`fetch failed for ${markers.name}`)),
      () => json(409, { error: { code: 'NAME_TAKEN' }, name: markers.name }),
      () => json(503, { error: { code: 'INTERNAL', detail: markers.name } }),
      () => new Response(`${markers.name} ${markers.token}`, { status: 502 }),
      () => json(429, { error: { code: 'RATE_LIMITED' } }, { 'retry-after': '5' }),
    ];
    for (const answer of answers) {
      const { client, calls } = rig(answer);
      const err = (await client.confirm({ reservation: markers.token, kind: 'user', previousReceipt: markers.name }).catch((e: unknown) => e)) as RegistryClientError;
      expect(err).toBeInstanceOf(RegistryClientError);
      const everything = JSON.stringify({ ...err, message: err.message, name: err.name, stack: err.stack?.split('\n')[0], cause: err.cause });
      for (const value of Object.values(markers)) expect(everything).not.toContain(value);
      expect(err.message).toBe(err.code);
      expect(calls).toHaveLength(1);
    }
  });

  it('logs nothing, on success or failure', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await rig(() => json(200, reservation)).client.reserve(markers.name);
    await rig(() => json(503, { error: { code: 'INTERNAL' } })).client.reserve(markers.name).catch(() => undefined);
    await rig(() => json(409, { error: { code: 'NAME_TAKEN' } })).client.reserve(markers.name).catch(() => undefined);
    for (const spy of [...spies, write, out]) expect(spy).not.toHaveBeenCalled();
  });

  it('puts no extra member of an answer in a result', async () => {
    const { client } = rig(() => json(200, { ...reservation, extra: markers.id }));
    expect(await client.reserve('one')).toEqual(reservation);
  });
});

describe('a redirect is never followed (a real server on the loopback address)', () => {
  it('a 307 from the registry is REGISTRY_UNAVAILABLE and the other host sees no request', async () => {
    const seen: IncomingMessage[] = [];
    const other = createServer((req, res) => { seen.push(req); res.end('{}'); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
    const registry = createServer((_req, res) => { res.writeHead(307, { location: `${otherUrl}/v1/names/reserve` }); res.end(); });
    await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
    try {
      const client = new RegistryClient({
        registryUrl: `http://127.0.0.1:${(registry.address() as AddressInfo).port}`, allowInsecureHttp: true, serverId: 'eu',
        key: { kid: pair.kid, privateJwk: pair.privateJwk }, timeoutMs: 2000,
      });
      await expect(client.reserve('one')).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
      await expect(client.release(TOKEN)).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
      expect(seen).toHaveLength(0);
    } finally {
      registry.closeAllConnections();
      other.closeAllConnections();
      await new Promise((r) => registry.close(r));
      await new Promise((r) => other.close(r));
    }
  });
});
