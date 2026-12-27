# @amalit/registry-client

What a server needs to use the Amalit registry, in one package: the formats and their checks, the request signer, an HTTP client, and
a fake registry for the server's own tests. The registry's rules are in its repository; the files in `vectors/` are the reference for
any other implementation of these formats.

The package has two dependencies, `jose` and `zod`. `vitest` is an optional peer dependency, needed only by `./contract`.

| Import                                   | What it is                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| `@amalit/registry-client`                | the client, the token checks (`verifyReceipt`, `verifyLink`, `verifyChange`), the builders   |
| `@amalit/registry-client/fake`           | `FakeRegistry`, the registry in memory, for tests; never import it in production code         |
| `@amalit/registry-client/contract`       | `registryContract`, the suite that judges the real registry and the fake alike (needs vitest)  |

## A client

```ts
import { RegistryClient } from '@amalit/registry-client';

const registry = new RegistryClient({
  registryUrl: 'https://registry.example',  // the registry's address as it names itself: an origin, `https`
  serverId: 'my-server',
  key: { kid, privateJwk },                  // this server's Ed25519 key, from its secret store
});

const [verdict] = await registry.checkNames(['someone']);
const { reservation } = await registry.reserve('someone');
const { id } = await registry.confirm({ reservation, kind: 'user' });
// ...the server's own transaction commits, then:
const { receipt } = await registry.commit(reservation);
```

Every call is signed and bounded by `timeoutMs` (default 5000). A registry that cannot be reached, answers 5xx or answers something
that is not its format is `REGISTRY_UNAVAILABLE`; a refusal keeps its code. The error carries the code and, for a 429, `retryAfter`
in seconds. It never carries a name, an id or a token.

The methods: `info`, `checkNames`, `reserve`, `confirm` (with `previousReceipt` for a rename), `commit`, `release`, `suspend`,
`unsuspend`, `changes`, `suspended`, `directory` (with the ETag of the copy you hold), `addKey`, `retireKey`.

## The fake registry

```ts
import { FakeRegistry } from '@amalit/registry-client/fake';

const registry = new FakeRegistry();                       // https://registry.test, a clock that starts now
const { client, kid, privateJwk } = await registry.addServer({ id: 'mine', canSuspend: true });

const { reservation } = await client.reserve('someone');
await client.confirm({ reservation, kind: 'user' });
registry.failNext('/v1/names/commit', 'drop-answer');      // the commit happens, the answer is lost
await client.commit(reservation).catch(() => undefined);
const { receipt } = await client.commit(reservation);      // the same receipt, as the real registry gives it

registry.advance(3601);                                    // windows end by the fake's clock
registry.pendingPush('mine');                              // the change tokens the registry would push to this server
```

Pass `registry.fetch` as the `fetch` option of any `RegistryClient` that should talk to it; `registry.registryKeys()` and
`registry.directory()` give what `verifyReceipt`, `verifyChange` and `verifyLink` check against. Its receipts and changes are signed
with real P-256 keys made when it is built, so those verifiers accept them.

It follows the registry's rules: the 60-minute reservation and the 900-second commit window, the same id on a repeated confirm and the
same receipt on a repeated commit, `tmp-` names and reserved words as `NAME_TAKEN`, the rename rules, the identity state rule with one
numbered change per pass, the request signature with its codes, the daily claim limit (counted at the reserve) and the daily limit
of five added keys. It does not imitate the per-minute rate limits (use `failNext`), the reissue and `rehome` routes, or the push's
delivery.

- **Scene:** `addServer`, `setServerState`, `revokeServerKey`, `reserveWord`, `importRetired`, `blockIdentity`, `unblockIdentity`,
  `rotateRegistryKey`, `setRegistryKeyState`, `setPrefixLength`.
- **Time and faults:** `advance(seconds)`, `setDown(true)`, `failNext(route, 'network' | 'internal' | 'drop-answer')`. A request's
  signature is judged by the wall clock, so `advance` never expires a signed call.
- **Looking:** `registryKeys()`, `directory()`, `calls()` (server, method and path; no body), `nameState(name)`.
- **Push:** `pendingPush(serverId)`, `ackPush(serverId, seq)`, `forgeChange({ seq, id, change, kid?, typ? })` (also
  `{ change: 'noop', seq }`).

The same suite judges it and the real registry. In a test file: `registryContract(async () => target)` from
`@amalit/registry-client/contract`; this package's own `src/fake/fakeRegistry.test.ts` is the example.

## Error codes

A refusal of the registry has one of these codes (the HTTP status is the registry's):

| Code | Status | Meaning |
| --- | --- | --- |
| `BAD_REQUEST` | 400 | the body or the query is not of the route's shape |
| `NAME_INVALID` | 400 | not a name the registry holds |
| `RECEIPT_INVALID` | 400 | the previous receipt of a rename does not verify |
| `PREFIX_TOO_LONG` | 400 | a prefix longer than the registry's current prefix length |
| `UNAUTHENTICATED` | 401 | no `Amalit-Server` credential |
| `REQUEST_SIGNATURE_INVALID` | 401 | the signed request is not valid for this call |
| `REQUEST_EXPIRED` | 401 | outside the 60-second window |
| `REQUEST_REPLAYED` | 401 | the `jti` was seen |
| `KEY_NOT_ACTIVE` | 401 | the signing key is retired or revoked |
| `SERVER_NOT_JOINED`, `SERVER_SUSPENDED`, `SERVER_REVOKED` | 403 | the server's state |
| `NOT_PERMITTED` | 403 | the server may not suspend |
| `NOT_HOLDER` | 403 | the receipt is another server's |
| `RESERVATION_NOT_FOUND`, `IDENTITY_UNKNOWN` | 404 | no such reservation (or its window passed), no such identity |
| `NAME_TAKEN` | 409 | reserved, held or retired |
| `RECEIPT_STALE` | 409 | the old name of a rename is no longer held |
| `REISSUE_OPEN` | 409 | the receipt's key is in reissue |
| `KEY_LIMIT_REACHED`, `LAST_ACTIVE_KEY` | 409 | two active keys at most, one at least |
| `RATE_LIMITED`, `CLAIM_LIMIT_REACHED` | 429 | a limit; `retryAfter` says when |

The client adds codes of its own, for what it refuses before a call: `REGISTRY_UNAVAILABLE`, `REGISTRY_URL_INVALID`,
`SERVER_ID_INVALID`, `KEY_INVALID`, `TIMEOUT_INVALID`, `SIGNING_FAILED`, `REQUEST_PATH_INVALID`. The verifiers throw
`RECEIPT_INVALID`, `CHANGE_INVALID` (with `unknownKid` when the key is in no list), `LINK_INVALID` (with `check`, 1 to 8) and
`COPIES_STALE`; the builders throw `LINK_INPUT_INVALID`, `HOP_INPUT_INVALID` and `BIND_INPUT_INVALID`.

## Vectors

`vectors/` holds signed receipts, changes and links with the verdict each must get, made by `scripts/make-vectors.ts`. They are the
reference for another implementation of these formats; this package's tests run them.
