# Test vectors of `@amalit/registry-client`

Published test cases for the link and the change token. Any implementation of the checks (the registry, amalit-server, a fake
registry, another language) must give each vector its expected result.

**The keys are public test material.** `keys.json` holds fixed keys, private ones included, made only to build these vectors. They
protect nothing. Never use them anywhere else; no scanner or person should mistake them for a leak.

## What a vector is

One JSON file per vector, in `link/` or `change/`; `list.json` names them all with their expected result.

A **link** vector:

| field | meaning |
|---|---|
| `name`, `description` | what it tests |
| `token` | the link, compact JWS |
| `directory` | the directory fetched for this link (`GET /v1/directory`, the `Directory` type) |
| `directoryFetchedAt` | when it was fetched (ISO time) |
| `now` | the verifier's clock (ISO time) |
| `self` | this server's id |
| `registry` | the registry's address (the receipt's `iss`) |
| `blocked` | the ids the prefix query answers; absent means none |
| `jtiSeen` | `true`: the `jti` was seen before, so `claimJti` answers false |
| `expect` | `"ok"`, or `{ "code", "check"? }`: `LINK_INVALID` with the number of the failed check, or `COPIES_STALE` |

Run it as `verifyLink(token, { self, registry, directory, directoryFetchedAt, now, claimJti, fetchBlocked })`, with `claimJti` answering
`!jtiSeen` and `fetchBlocked` answering `blocked ?? []`. The result must equal `expect`; a failure's check number must match.

A **change** vector has `token`, `registryKeys` (the directory's registry keys), `registry`, `expect` (`"ok"` or `{ "code": "CHANGE_INVALID",
"unknownKid"? }`), and for the `seq` ones a `cursor` and the `step` that `seqStep(seq, cursor, { noop })` must give (`noop` is true when the change is a no-op: it is never applied and never moves the cursor). Run
`verifyChange(token, registryKeys, { issuer: registry })`.

## Notes for implementers

- **A no-op is never applied** and never moves the cursor: use `stepOf(verified, cursor)`, not `seqStep` alone.
- **A retired key still verifies old hops, whatever their `iat`** (by design: old links stay checkable). A leaked retired key of an intermediate server can sign hops for any receipt its holder has; only the link's issuer must sign with an active key. Treat a retired key as retired, not as harmless.
- **ES256 tokens (receipt, change) have one spelling**: canonical base64url and a low S.

## What is not here yet

`bind` (the proof of the same person), its digest and check 8 wait for Holger's answer to QAIK. Their vectors arrive with them. A link
that carries a `bind` claim fails now, as an unknown claim (check 1).

## Rebuilding

`pnpm --filter @amalit/registry-client exec tsx scripts/make-vectors.ts` writes them again; with `--check` it builds them in memory and
compares the names and the expected results with the committed files (ES256 signatures and `jti`s differ on every run, so the
committed files are the reference, not their bytes).
