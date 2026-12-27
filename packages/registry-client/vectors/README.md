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
| `accepts` | what the verifying server accepts as proof (check 8): `google`, `github`, `email` and `appleTeam?` |
| `jtiSeen` | `true`: the `jti` was seen before, so `claimJti` answers false |
| `expect` | `"ok"`, or `{ "code", "check"? }`: `LINK_INVALID` with the number of the failed check, or `COPIES_STALE` |

Run it as `verifyLink(token, { self, registry, directory, directoryFetchedAt, now, claimJti, fetchBlocked, accepts })`, with `claimJti` answering
`!jtiSeen` and `fetchBlocked` answering `blocked ?? []`. The result must equal `expect`; a failure's check number must match.

A **change** vector has `token`, `registryKeys` (the directory's registry keys), `registry`, `expect` (`"ok"` or `{ "code": "CHANGE_INVALID",
"unknownKid"? }`), and for the `seq` ones a `cursor` and the `step` that `seqStep(seq, cursor, { noop })` must give (`noop` is true when the change is a no-op: it is never applied and never moves the cursor). Run
`verifyChange(token, registryKeys, { issuer: registry })`.

## Notes for implementers

- **A no-op is never applied** and never moves the cursor: use `stepOf(verified, cursor)`, not `seqStep` alone.
- **A retired key still verifies old hops, whatever their `iat`** (by design: old links stay checkable). A leaked retired key of an intermediate server can sign hops for any receipt its holder has; only the link's issuer must sign with an active key. Treat a retired key as retired, not as harmless.
- **ES256 tokens (receipt, change) have one spelling**: canonical base64url and a low S.

## The proof of the same person (`bind`, check 8)

A link carries one `bind` entry `{ m, d, team? }`: the method the person picked (`google`, `github`, `apple`, `email`), `d = base64url(SHA-256("amalit-bind-v1\n" + jti + "\n" + m + "\n" + value))` over UTF-8 bytes (the `jti` is exactly 22 base64url characters; the value of an `email` is trimmed and lower-cased with the JavaScript rules, `trim().toLowerCase()`: another language must fold a non-ASCII address the same way or compute another `d`; the test `bind.test.ts` pins one: `ÉLÈVE@Exämple.TEST` with the `jti` of 22 `A` gives `AFb-iT5ifGCl84LkEU2MEHq9MnINe-OzO7Qxxv23y1Q`), and for `apple` only the issuer's developer team. Check 8 reads the shape and the kind; the receiving server recomputes `d` (`bindDigest`) from the proof the person gives and compares. Use `matchesBind(verified, proof)` for the compare; for `apple`, `proof.team` is the receiving server's own accepted team (the one check 8 compared with `accepts.appleTeam`), not something the person supplies.

**A link reveals its proof to whoever can guess it.** `d` hides nothing: it is a plain hash that anyone who sees the link can test a guess against, so a provider account id or an email address that is guessed can be confirmed (a GitHub id fell out of a million guesses in 207 ms). The receiver has to recompute `d` from public inputs, so no secret can go into it. So **a link is never logged, never put in a URL or a header a third party sees, and never kept past its 300 seconds** (no server, no proxy, no error report). The registry never receives a link.

The vectors `bad-8-*` fail at check 8, and a blocked id still fails at check 7 first.

## Rebuilding

`pnpm --filter @amalit/registry-client exec tsx scripts/make-vectors.ts` writes them again; with `--check` it builds them in memory and
compares the names and the expected results with the committed files (ES256 signatures and `jti`s differ on every run, so the
committed files are the reference, not their bytes).
