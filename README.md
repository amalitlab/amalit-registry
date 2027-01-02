# amalit-registry
Amalit's global name registry: unique handles and org names across servers, identities, joined servers and the server list

The service's public promise is [`docs/PROMISE.md`](docs/PROMISE.md). The plan is
[amalitlab/amalit-registry#1](https://github.com/amalitlab/amalit-registry/issues/1).

The registry runs at `registry.amalit.ai`, on Amalit's servers in the United States. To deploy and operate it, follow [`docs/RUNBOOK.md`](docs/RUNBOOK.md): the first deployment, the settings, the backups and the restore steps, the host check (`pnpm check:host`) and the smoke test (`pnpm smoke`).

## Develop

You need Node 22, pnpm 11 (`corepack enable`) and PostgreSQL.

```sh
pnpm install
pnpm prisma generate          # needs DATABASE_URL set; it does not connect
pnpm build:client                # builds packages/registry-client: `src/` imports it as `@amalit/registry-client`, which resolves to its dist/ (tsc needs it)
```

The variables are listed in [`.env.example`](.env.example). They are read from the environment: nothing loads a
`.env` file, so export them or put them before the command.

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | The service's own database role |
| `REGISTRY_PUBLIC_URL` | required | The registry's public address, for example `https://registry.amalit.ai`, with no trailing slash |
| `PROMISE_URL` | the `docs/PROMISE.md` of this repository | The address of the published promise, served by `GET /v1/info` |
| `PORT` | `4100` | Listen port |
| `LOG_LEVEL` | `info` (`silent` under Vitest) | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `NODE_ENV` | unset | `production` turns on the production-only refusals of later slices. Two things need it to be `development` or `test` after trimming (one rule, `src/lib/devEnvironment.ts`): the software signer, and an `http:` server address in `server-add` and `server-set` (https is always accepted). Any other value, an odd spelling (`Production`, `prod`), an empty one or an unset one counts as production and refuses them, so a local run of those scripts with `http:` addresses needs `NODE_ENV=development` |
| `SIGNER` | `kms` | `kms` signs through AWS KMS; `software` holds a key in the process, for development and tests only. Refused unless `NODE_ENV` is `development` or `test` after trimming (also by `pnpm admin:registry-key-add --software`) |
| `KMS_KEY_ID` | required when `SIGNER=kms` | The KMS key that signs: a key id, key ARN, alias name or alias ARN. It must be the `current` row of `registry_keys` |
| `SOFTWARE_SIGNER_JWK` | required when `SIGNER=software` | A P-256 private JWK (`kty`, `crv`, `x`, `y`, `d`) |
| `AWS_REGION` and the AWS credentials | the AWS SDK's own | Read by the AWS SDK as usual (the default credential chain) when `SIGNER=kms` |
| `TRUST_PROXY_HOPS` | `0` | How many proxies in front of the registry add `X-Forwarded-For` (Express's `trust proxy`). At `0` the client address is the connection's: behind a proxy every caller would then be one address, so set it there (R12) |
| `RESERVATION_TTL_SECONDS` | `3600` | How long a name reservation holds the name (R5a), from 1 to `3600`: the promise says "up to about an hour", so a larger value stops the boot |
| `COMMIT_WINDOW_SECONDS` | `900` | How long a name stays `pending` after the confirm, and `active` after the commit (so a repeat of either call, after a lost answer, still works), from 1 to `900`: the promise says "up to about an hour" in all, so a larger value stops the boot |
| `REISSUE_MAX_NOTES_PER_SERVER` | `10000` | During a reissue (R14a), the most `gone` and `orphaned` notes one server may present in a run, and, as a separate count, the most `linked` notes it may leave in the judged phase (R14b, #144); past either the route answers `REISSUE_NOTE_LIMIT`. The number of names a server presents as `held` is never capped, but one name takes at most 8 `held` notes from one server (`REISSUE_NOTE_LIMIT` too, not this setting). From 1 |
| `PUSH_INTERVAL_SECONDS` | `10` | How often the host that holds the push lock wakes without a change (and probes its lock connection), and how often another host tries to take the lock over; a change wakes the holder at once. From 1. |
| `PUSH_FAIL_FLAG_HOURS` | `24` | After this many hours of failing pushes to one server, one `push-failing` operator event is written for it (it stays `joined`). From 1. |
| `PUSH_MAX_IN_FLIGHT` | `32` | At most this many pushes to servers in the air at once, so servers that hang cannot use up the sockets. From 1. |
| `PUSH_ALLOW_PRIVATE_ADDRESSES` | `false` | `true` lets a server's `push_url` be `http:` and name a loopback or private address (development and tests only; refused at boot unless `NODE_ENV` is `development` or `test`). Without it a `push_url` must be `https:` and resolve only to public addresses, checked on every connection. |
| `RESTORE_STATE` | `false` | `true` puts the registry in the restore state (R12a): the registry is closed to servers while the operator puts names and identity numbers back after a restore. `POST /v1/names/check` still answers joined servers; every other signed route answers `503` (`{"error":{"code":"INTERNAL"}}`); the public routes stay open. Read at start (restart to change it). `admin:name-restore` and `admin:identity-restore` refuse unless it is exactly `true` in **their** environment too (set it for the script run as well as for the host) AND a host in the restore state holds the `restore-state` lock. Any value but `true` or `false` stops the boot |
| `LIMIT_PUBLIC_PER_MINUTE` | `60` | Calls a minute to the public routes, by client address |
| `LIMIT_BAD_SIGNATURE_PER_MINUTE` | `30` | Signed requests refused a minute, by client address; past it the address is refused before its signature is checked |
| `LIMIT_SIGNED_PER_MINUTE` | `600` | Signed calls a minute, by server |
| `LIMIT_RESERVE_PER_MINUTE` | `120` | `names/reserve` calls a minute, by server (R5a) |
| `LIMIT_CHECK_PER_MINUTE` | `20` | `names/check` calls a minute, by server (R5a) |
| `LIMIT_SUSPEND_PER_HOUR` | `60` | `identities/suspend` calls an hour, by server (R8a) |
| `LIMIT_SUSPENDED_PER_MINUTE` | `120` | `identities/suspended` calls a minute, by server (R8a) |
| `LIMIT_CHANGES_PER_MINUTE` | `60` | `identities/changes` calls a minute, by server (R8a) |
| `LIMIT_KEYS_PER_DAY` | `5` | Keys that may be created for one server in 24 hours, checked by `POST /v1/server/keys` (R13). Counted from the stored keys (`created_at`), so a restart or another host changes nothing; a refused call uses no place. The registry host stamps `created_at`, and the count compares it with the database's `now()`. Keys the operator adds with `admin:server-add` or `admin:server-key-replace` count too, so they can leave fewer rotations, or none, for that day. Not a per-minute limit: no `Retry-After` but `86400` |

A missing or malformed variable stops the boot with `config.invalid: <names>` on stderr and exit code 1. It names the
variables, never a value.

The boot then makes the signer and checks it against `registry_keys`: a signer it cannot make (the KMS does not answer,
or the key is not a P-256 signing key) stops it with `signer.unavailable`, and one whose key is not the `current` row
with `signer.not_current`. Both exit with 1 before the port opens.

### Tests

The tests run against a real PostgreSQL database, `amalit_registry_test`, which they empty. They apply the migrations
with `prisma migrate deploy` once per run. The database is `postgresql://postgres:postgres@localhost:5432/amalit_registry_test`
(the CI service) unless `TEST_DATABASE_URL` names another; `DATABASE_URL` is never used for it.

```sh
createdb amalit_registry_test
pnpm test
pnpm tsc --noEmit -p .
```

### Run the server

In development, sign with a software key (it needs `NODE_ENV=development`, for `registry-key-add --software` too), and add its public half as the registry's first key:

```sh
pnpm prisma migrate deploy    # applies prisma/migrations to DATABASE_URL
export DATABASE_URL=postgresql://… REGISTRY_PUBLIC_URL=http://localhost:4100 NODE_ENV=development SIGNER=software
export SOFTWARE_SIGNER_JWK="$(node -e "console.log(JSON.stringify(require('node:crypto').generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'})))")"
pnpm admin:registry-key-add --software --actor "$USER"
pnpm dev
curl -s localhost:4100/healthz ; curl -s localhost:4100/v1/info ; curl -s localhost:4100/.well-known/jwks.json
```

### The registry's keys

`pnpm admin:registry-key-add --kms-key-id <id>` reads a KMS key's public half and adds it: the first key is `current`,
any later one `verify_only` (published, signing nothing yet). `pnpm admin:registry-key-rotate --kid <kid>` makes a
`verify_only` key `current` and the old one `verify_only`, which stays published for good. After a rotation restart
each host with `KMS_KEY_ID` set to the new key: until then it signs with the old key, whose receipts still verify. Each
script writes one `operator_events` row and needs `--actor` or `OPERATOR`.

### A server's keys: a stolen key

`pnpm admin:server-key-replace --id <server> --public-jwk <file> [--revoke <kid,kid>] [--retire <kid,kid>] [--keep <kid,kid>] [--keep-retired-before <date>]`
adds the server's new key and, in one transaction, revokes or retires the keys named. **Every key that is not `revoked` must be
named**, in `--revoke`, `--retire` or `--keep`: an `active` one and a `retired` one alike, since a retired key still verifies what
it signed (`--keep` leaves a key as it is: an active key stays active, a retired key stays retired; a server holds two `active`
keys at most, so one active `--keep` fits beside the new key). A replace that leaves one unnamed is refused with `failed:
key-unnamed` and one line per unnamed key, so the operator sees what a thief added, and a key
it added and then retired; nothing changes. After a success the script prints `ok`, one line per key still active
and one per key left retired. A line reads `active <kid> created <date>` or `retired <kid> created <date> retired <date>`
(UTC, from the registry's own clock, which an operation cannot set back). A `--keep` with no value is refused (`failed: BAD_REQUEST`). A kid is a
public thumbprint, never a key.
`pnpm admin:server-key-revoke --id <server> --kid <kid>` revokes one key (never the last active one).

**How to name each old key.** Rotation retires a key; it does not revoke it. So name the old retired keys you recognise with
`--keep`: they stay retired and still verify what they signed, and the links that ran through them keep working. Use `--revoke`
only for a key that was stolen, a key the thief added, or one you cannot account for. A revoked key verifies nothing: every
link whose chain has a hop signed by that key fails, and those people have to link again. Do not revoke a key just to shorten
the list. The replace asks for every key because a key the thief added and then retired still verifies what it signed: the
operator must look at it and say what becomes of it. **The dates are for recognising a key, never for judging it "old enough":**
a key created after the theft is suspect, and a key retired after the theft may be one the thief retired; but a retired key is
revoked only when it was stolen, a thief added it, or you cannot account for it, never because of its age (a chain has no
expiry, so a key retired years ago can still be needed). The refusal reasons are listed in `src/lib/operatorError.ts`
(`OPERATOR_REASONS`); there `key-not-active` is explained: for `--keep` it means the key is `revoked`, for `--retire` that it
is not `active`.

`--keep-retired-before <date>` (`YYYY-MM-DD`, UTC midnight, or an ISO time with `Z` or an offset) keeps every key that was
`retired` before that date, as if each were named in `--keep`: it stays retired, and the output lists it. The registry's database
sets `retired_at`, so a thief cannot backdate it, and a key retired before the theft cannot be one the thief added. **Choose a
date before the earliest possible theft**; when in doubt, take an earlier date and name the later keys one by one. Every other
key must still be named: a key retired after the date and not named is refused with `key-unnamed`, and an `active` key is never
kept by the date. A key named in `--revoke` is still revoked. A date in the future, or one that is not a date, is refused with
`failed: date-invalid`.

A thief who still holds a working key can add and retire keys between two attempts, so each replace meets a new unnamed
key. Stop that first:

```sh
pnpm admin:server-suspend --id <server>      # the server's calls are refused (once the server routes exist, R4)
pnpm admin:server-key-replace --id <server> --public-jwk ./new.jwk.json --revoke <thief kids> --keep <real kid>
                                             # a suspended server takes a replace and stays suspended
pnpm admin:server-unsuspend --id <server>
```

`pnpm admin:suspension-lift --server <server> --id <identity id>` lifts one server's suspension of one identity.

### After a restore: the restore state and the put-back scripts (R12a)

While the operator puts names and identity numbers back after a restore, the registry is closed to servers: start every host with
`RESTORE_STATE=true`. In that state exactly `POST /v1/names/check` still answers joined servers (they report which names are `free`; a
trailing slash or another letter case is another path and gets the same `503` as every other route), and every other signed route
answers `503` (`{"error":{"code":"INTERNAL"}}`, before authentication, so an unsigned caller gets `503` too). The public routes stay
open. Reopen it by restarting without the setting.

**The scripts check the host, not only your shell.** A host in the restore state holds the session lock `restore-state` for as long as it
runs, and both scripts refuse (`failed: not-in-restore-state`) unless `RESTORE_STATE=true` is in their own environment AND some host holds
that lock. So a host forgotten or restarted without the setting stops the scripts. One lock cannot say that every host is in the restore
state: start all of them with it, and check each one answers `503` to a signed route other than `names/check`.

```sh
RESTORE_STATE=true OPERATOR=me pnpm admin:name-restore --batch < names.txt
RESTORE_STATE=true OPERATOR=me pnpm admin:identity-restore --id <identity id>
```

**The order, and why (U10).** Put back ALL names in one pass, then ALL ids in a separate pass, each in sorted order: never person by person
and never in the order of a server's report. The database links rows by their transaction and their time, so one name put back at a time
would carry its own moment, and a person-by-person run would pair each name with the id put back next to it.

- `name-restore --batch` reads standard input, one line each: `<name>`, or `<name> <old name>` for a rename (the old name is retired in
  the same step; an old name the restore lost is stored as `retired`, so nobody can claim it again). The whole pass is ONE transaction
  with ONE `operator_events` row that counts (`restored`, `retired`) and holds no name: every name of the pass shares one transaction id
  and one time, the time of the pass, and the names are written sorted. A line that cannot be done rolls the whole pass back and prints only
  the reason. `--name <name> [--retire <old>]` is a pass of one: use it only for a single name. Keep `names.txt` off disk once the pass is
  done (the reports servers send are outside the registry, and the operator deletes them), and keep a rename out of your shell history
  (`HISTCONTROL=ignorespace` and a leading space) when you use the flags.
- A name that is not free (`active`, `retired`, reserved, held by a live reservation, a library word or a `tmp-` name) is refused with
  `failed: name-not-free` and nothing changes; that includes an old name that is a `tmp-` name: a rename whose old name cannot be stored
  rolls the new name back too.
- A platform name (`amalit.*`, `*.amalit.*`, `amalit.ai`, `hadronmemory.com`, `us.amalit.ai`; `src/lib/platformNames.ts`) is refused as the
  restored name with `failed: platform-name-reserved`, before anything is written, and it rolls the whole pass back: it would make an
  active holder that no server can claim. The one exception is `hadronmemory.com` or `amalit.ai` while the operator has named a joined
  server for the platform's roots (`server-set --can-claim-platform-roots true`). An old name (`<old name>`, `--retire`) may be a platform
  name: it is stored as `retired`, which only adds a refusal. The refusal prints the reason only, no name and no line number (U5).
- `identity-restore` inserts one identity number as `active` and refuses one that exists (`failed: identity-exists`); it takes an id and never
  a name. Its event holds the id and no name.

Neither script prints anything but `ok` or `failed: <reason>`, and neither keeps a copy of what it is given. Never put a name beside an
identity number in one report or one command line.

### After a restore: raise the feed number before re-applying suspensions (R12b)

A restore takes the feed number back (it was 50, it is 40; changes 41 to 50 are lost). A suspension the operator re-applies would get
41, a number a server at 50 has already passed, and that server would skip it: it would never be applied. So, **before** re-applying any
suspension, raise the feed number past every server's position:

```sh
RESTORE_STATE=true OPERATOR=me pnpm admin:feed-raise --to <n>
```

`<n>` is **the highest position any joined server reports, plus 1,000,000** (the margin covers a server that was offline and did not
answer; the numbers in between are never issued and cost nothing). It runs in the restore state only (the same check as the put-back
scripts: `RESTORE_STATE=true` in the shell AND a host holding the restore lock), it only ever moves the number up (`failed:
feed-not-raised` for a number at or below the current one), and one run raises it by at most 1,000,000,000 (`failed: feed-raise-too-far`;
it can be run again). It writes one `operator_events` row (`feed-raise`, the numbers before and after, no name and no id). A server behind
the restored position reaches the new number by pulling the feed: a pushed change that is not its next number makes it pull, and a pulled
answer is applied in order whatever numbers are missing (`seqStep` is for pushed changes only; amalit-server#8929).

After the raise `pnpm admin:stats` shows every server as behind (it compares each server's position with the feed number) until the next
change is sent or the server pulls; that is expected, not a fault.

### Suspensions, blocks and the feed (R8a)

A server with `can_suspend` suspends an identity (`POST /v1/identities/suspend`, 60 an hour per server); any joined server lifts
its own suspension (`POST /v1/identities/unsuspend`), also one that lost `can_suspend`, and a lift deletes the row. A server
reaches only its own suspensions. Every joined server reads the same numbered feed (`GET /v1/identities/changes?since=<n>`: the
changes after `n`, 1,000 at most, and `last`; with `since` the caller's place in the feed, `push_acked_seq`, moves up to it, never
down) and checks older suspensions with `POST /v1/identities/suspended` `{ prefix }` (0 to `prefixLength` hex characters, from
`GET /v1/info`; a longer one is `PREFIX_TOO_LONG`). `prefixLength` is sized by the daily job `prefix-length` and never shrinks.
`since` is the only query parameter in the API; ids and prefixes travel in bodies and are never logged.

The operator blocks and unblocks an identity:

```sh
OPERATOR=me pnpm admin:identity-block --id <identity id> --as suspended   # or: --as deleted
OPERATOR=me pnpm admin:identity-unblock --id <identity id>
```

Neither touches a server's suspensions. **What the scripts do with a block that exists:** `identity-block --as suspended` on an id
already blocked as `deleted` turns the block into `suspended` (and the id stays blocked, no change is written); the other way
round likewise. `identity-unblock` removes whichever block there is: the id becomes `active` and a `lifted` change is written,
unless a server's suspension is still open, in which case it stays `suspended` and nothing is written. The feed carries
`suspended` and `lifted` only, so a `deleted` block goes out as `suspended`. `--as deleted` is **Proposed**: that only the
operator sets it still needs Holger's word; it is not shipped as decided. `identity-unblock` on an id with no block prints
`failed: block-not-found`.

`pnpm build` compiles to `dist/` and `pnpm start` runs it. The Docker image (`docker build -t amalit-registry .`)
generates the client and applies the migrations when it starts (`scripts/docker-start.sh`), using `MIGRATE_DATABASE_URL`
for the migrations when it is set.

The rate limits are counted in memory on each host, so a ceiling is its number times the hosts. Over a limit the
answer is 429 `RATE_LIMITED` with `Retry-After: 60` (`3600` for the hourly one).

### Claiming a name, and the first boot (R5b)

A name is claimed in three signed calls: `POST /v1/names/reserve` (a reservation, up to an hour), `POST /v1/names/confirm`
`{ reservation, kind }` (the name becomes `pending`; a `user` claim learns its identity `id`; no receipt yet), and
`POST /v1/names/commit` `{ reservation }` (the name becomes `active` and the answer is the signed receipt). Each of the last two
can be repeated for `COMMIT_WINDOW_SECONDS` if its answer is lost: a repeated confirm answers the same `id`, a repeated commit
the same receipt, byte for byte, from any host. The row has one window: the confirm sets it to `COMMIT_WINDOW_SECONDS` from then, the commit sets it again from the commit, and every repeat (of either call) is answered until that window ends and does not move it. So a repeated confirm after the commit is bounded by the commit's window. A repeated confirm with the other `kind` is `BAD_REQUEST`. The receipt waits in the
`handles` row sealed with a key derived from the reservation token (`src/lib/seal.ts`), so a copy of the table cannot read it.

**Rehome (R15).** `POST /v1/receipts/rehome` `{ receipt, hops, storedAt }` (1 to 8 hops): during a run, a joined server presents the receipt of a person whose holder is revoked, with the chain it stored; the answer is `{ status: 'noted' | 'review' | 'refused' }`, or `{ status: 'issued', receipt }` once the operator approved the name. Outside a run it is `REHOME_CLOSED`, and so it is for a user's receipt that verifies but whose holder is not the server of the open run ("not open now, ask later"; the answer never says whose run is open). During a run a receipt that does not verify is `RECEIPT_INVALID`. `pnpm admin:rehome-open`, `rehome-issue` and `rehome-close` run it (see docs/RUNBOOK.md).

**Reissue (R14a).** `POST /v1/receipts/reissue` `{ held?, gone?, orphaned?, done? }` (lists up to 100) answers `{ held?, done }`: during a run, each `held` receipt under the exposed old key, an older `verify_only` key or a `current` key is `noted` (the note records whether its key was the exposed one) or `refused` (`RECEIPT_INVALID` for a revoked or unknown key or a bad receipt, `NOT_HOLDER`, `RECEIPT_STALE`); outside a run it is `REISSUE_CLOSED`. It issues nothing. `pnpm admin:reissue-open` opens a run (see docs/RUNBOOK.md).

**Reissue, judged (R14b).** After `pnpm admin:reissue-issue --judge`, the same route takes `{ held?, linked?, linkedDone? }` (lists up to 100) and answers `{ held?, linked?, done, linkedDone }`: a clean `held` receipt under the exposed key is answered `{ status: 'issued', receipt }`, a new receipt with the same name, kind, id and holder under the new key; a name under review `review`; one the operator refused `refused`; a receipt matching no exposed-key note `refused` `RECEIPT_INVALID`; one under another key (it is still good: keep it) `refused` `REISSUE_CLOSED`. Until the judging, a server that sent `done` may still send `held` receipts under the new key (a name it stored during the run); nothing else after `done`. Each `linked` receipt (one this server stores for an account it received by link) is `matches`, `pending`, `review`, `keep`, `refuse`, or `invalid` (`RECEIPT_INVALID`; never `refuse`). `gone`, `orphaned` and `done` are `BAD_REQUEST` once judged, and `linked` and `linkedDone` while presenting. Each receipt of a call beyond the first counts as one more signed call toward `LIMIT_SIGNED_PER_MINUTE`. `pnpm admin:reissue-issue --list` and `--decision` are the operator's review; `pnpm admin:reissue-close` ends the run.

The daily claim limit counts a claim when it is **reserved**, so a server cannot hold many reservations and confirm them later; a
reservation that is released or lapses stays counted for the day, because the registry keeps no server beside a reservation.

A name reservation is a secret that names no server, so the registry cannot attribute live reservations to a server or cap
them per server. What bounds squatting is `LIMIT_RESERVE_PER_MINUTE` and the hold, `RESERVATION_TTL_SECONDS` (an hour at
most); a server that reserves at the limit can keep names held. A per-server cap would need the server stored with the
reservation, which rule U13 forbids; that is a design decision, not a fix.

On the first boot the registry makes 1,024 padding ids (never handed out), under a lock the other hosts wait for; every host then
mints its own batch of 256 ids before the port opens and keeps them, shuffled, in memory. A confirm takes an id from there and
writes nothing to `identities`.

### Renaming a name (R6)

A rename is a normal claim of the new name, and the confirm also carries `previousReceipt`, the receipt of the old name. Only the
server that holds that receipt may rename, a user's handle or an organization's slug alike, and the new receipt keeps the old
identity `id` (no new id is taken), the kind and the holder. The commit makes the new name `active` and the old name `retired` in
one transaction; a retired name is never given out again. Of two renames from one receipt, one wins: the other's commit answers
`RECEIPT_STALE` and its new name is freed. The refusals are `RECEIPT_INVALID` (a receipt the registry's keys do not verify, or
another registry's), `REISSUE_OPEN` (its key is awaiting a reissue), `RECEIPT_STALE` (the old name is no longer `active`),
`NOT_HOLDER`, and `BAD_REQUEST` (another kind, or the same name). A repeated confirm is answered from the seal before the previous
receipt is looked at, so it answers the same `id` even after the commit has retired the old name. A rename counts as a claim toward
the daily limit, at its reserve like any other. The old name travels to the commit only inside the seal, and is cleared with it.

### The reserved words

`pnpm admin:name-reserve --word <w>` adds a word for good: the name then answers `NAME_TAKEN` to everyone. It refuses a name
outside the root rule and a `tmp-` name, which nobody may take (`name-invalid`); a word the URN library already reserves
(`fixed-reserved-word`), because no row of it could ever be removed; and a name that is claimed, which is any existing row
except a reservation whose window has passed (`name-claimed`). `pnpm admin:name-unreserve --word <w>` frees it. It refuses
the five words the spec fixes, `ama`, `hrn`, `urn`, `platform` and `server`, and any other word the URN library reserves
(`fixed-reserved-word`), and anything that is not a reserved word (`not-a-reserved-word`): the operator's list only adds to
those. A `tmp-` row an earlier release made can always be freed, whatever the library says of `tmp-` names.
`pnpm admin:names-reserved` prints the words and writes no event. The first two write one `operator_events` row each (target
kind `name`, no detail).

The platform's own names are not words and not in this list: `amalit.ai`, `hadronmemory.com`, `us.amalit.ai` and every root that starts with
`amalit.` (`src/lib/platformNames.ts`, amalit-registry#152) answer `NAME_TAKEN` at reserve and `taken` at check, to every server. The one
way past it is the platform's own organization, through the ONE server the operator sets `can_claim_platform_roots` on (`pnpm admin:server-set --id <server> --can-claim-platform-roots true`; an operator act, logged as any `server-set`, naming the field and no value; a second server is refused, `failed: platform-claimant-exists`): that server may reserve
and confirm `hadronmemory.com` and `amalit.ai` (a first claim, as the backfill makes it, or the rename from the first to the second) and no
other platform name; every other server, and every server while none is set, is refused at the reserve. That it is the platform's organization
on that server is the server's own check (amalit-server#9896). `amalit`, `amalitlab`, `myamalit.com`, `x.amalitlab.com` and `foo.amalit` are not covered; `x.amalit.ai` is (#165).
`pnpm admin:names-platform-holders` is the read-only preflight: it lists every row that now matches, with its state (run it on a copy;
production needs its own register row). The rule refuses new claims only: a listed holder keeps its name. Which rows keep answering: an `active`, `pending` or `retired` row of a newly covered name is left as it is. A `reserved` row (a
reservation not yet confirmed) of such a name cannot be confirmed any more, except that the flagged server (`can_claim_platform_roots`) can still confirm `hadronmemory.com` and `amalit.ai` as an organization: the confirm asks the rule again and answers `NAME_TAKEN` to everyone else. A holder
cannot move a covered name to another server either: the move is a user-kind confirm, and a platform name is confirmed only as an organization by the one flagged server (#168).

### Importing names for a migration (R11)

`pnpm admin:names-import --file <path> --as retired|reserved [--skip-invalid] [--dry-run]` loads a file of names (one a line) as
`retired` (names a platform gave up: no one may claim them again) or as `reserved` (words). One import is one transaction and one
`operator_events` row (target kind `names`, the state as target, six counts as details), and it prints counts and line numbers,
never a name. An invalid line stops the import unless `--skip-invalid`; a name whose row cannot be changed (a live reservation, an
`active` name, a word or retired row of the other kind) is left as it is and reported by line number, and the command exits 1. An
expired reservation is taken over. A platform name (see `name-restore`) loads as `retired` without comment; as `reserved` it loads too, a
word row no confirm can reach, and its line number is printed (`platform-covered: <n>`, `platform-covered lines: …`; the listing changes no exit code: a covered line whose row is left as it is still ends the run with `names-conflicts`).
`--dry-run` rolls everything back. The whole procedure, including how a server gets a higher claim
limit for the days of its migration, is in [`docs/MIGRATION.md`](docs/MIGRATION.md).

### Signed requests and jobs

A joined server signs each call with one of its `active` Ed25519 keys (`signRequest` and `generateServerKeyPair` in
`@amalit/registry-client`) and sends `Authorization: Amalit-Server <token>`; `requireServer` (`src/api/signed.ts`)
checks it. The token's `bh` covers the body's bytes as the registry reads them, after any `Content-Encoding` is undone,
so sign the body before compressing it. A body the JSON parser does not read (another content type) is `BAD_REQUEST`.

A server does not build these calls by hand: `RegistryClient` (`@amalit/registry-client`, `packages/registry-client/src/client.ts`) makes
all thirteen of them (twelve signed, and the unsigned `info`). It serializes the body once and signs and sends those bytes, signs
every attempt anew, never retries, logs nothing, follows no redirect, and turns every failure of the transport (a network error,
a timeout, a status of 500 or more, `INTERNAL`, an answer that is not the expected JSON) into the one code `REGISTRY_UNAVAILABLE`, so
that a server can fail closed. `registryContract` (the subpath `@amalit/registry-client/contract`, which needs `vitest`, an optional peer
dependency) is the one suite that says what the API does; `src/test/contract.test.ts` runs it against this registry, and the fake
of R9c runs the same suite.

The server runs three jobs (`src/jobs/`), never under `NODE_ENV=test`:

- **the sweep**, every minute under the advisory lock `sweep`: spent request ids, expired name reservations and the spent
  windows of committed names;
- **the claim flush**, every minute on each host, with no lock: each host adds its own claim counts;
- **the counter cleanup**, daily under the lock `counter-cleanup`: `server_counters` rows more than 90 days old.

### How we check the promise (R10)

`docs/PROMISE.md` says what the registry keeps and never keeps. Three checks and one table keep the page and the code together:

- **The boot check** (`src/lib/assertDatabaseKeepsNoHistory.ts`, rule U7). At boot the registry reads the database's settings and refuses to start, with one line naming each rule and no value, if the database keeps a history of statements: statement logging (`log_statement` not `none`, `log_min_duration_statement` or `log_min_duration_sample` not `-1`, or a `log_transaction_sample_rate` above 0), parameter logging (`log_parameter_max_length_on_error` not `0`, `log_error_verbosity` not `terse`), commit timestamps (`track_commit_timestamp` not `off`), an audit extension (`pgaudit`, `auto_explain`, `pg_stat_statements`, preloaded or installed), or a publication or a logical replication slot that covers the handles or identities tables. A setting it cannot read counts as a violation. It is off only where `isDevelopmentEnvironment` says so (`development` and `test`, exactly); `Production`, `prod` and an unset `NODE_ENV` all refuse. **It runs at boot only**: a setting changed afterwards is not seen until the next start. Test it with `pnpm vitest run src/lib/assertDatabaseKeepsNoHistory.test.ts`.
- **The id test** (`src/test/identityIds.test.ts`, rule U2). 10,000 ids made the way the batch makes them must show no order by creation (the rank correlation of every prefix of length 1 to 8 stays under 0.05) and no fixed bits.
- **The canary over every route** (`src/test/canaryCycle.test.ts`, rules U4, U5, U9, U13). A whole life of a name and an identity runs through the real app, then every log line, every byte on stdout and stderr and every error report is searched for the names, the id and the prefix that were used, each token and receipt, the signing member and a hash of each. It also checks that the name and receipt routes never name the calling server in a log line, that the other signed routes do, that a request line has only its allowed keys, and that the routes the app registers, each as a method and a path, are exactly the routes the cycle called (a new method on a path already called counts as a new route). **It sees only what this process writes.** The database's own log, the proxy's log and the registry's memory are not read here: the boot check covers the first, and the operator's runbook (R12) the second.
- **The rules table** (`src/test/promiseRules.test.ts`). Each rule U1 to U14 names the test or boot check that holds it, the test asserts each file exists, and it compares the SHA-256 of `docs/PROMISE.md` with the hash Holger approved. This page changes only with his approval: change the hash in the same pull request that carries it.

Run all of them with `pnpm vitest run src/lib/assertDatabaseKeepsNoHistory.test.ts src/test/identityIds.test.ts src/test/canaryCycle.test.ts src/test/promiseRules.test.ts`.

## Rules every change keeps

- Every failure answers `{"error":{"code":"<CODE>"}}` and nothing else; codes are in `src/lib/errors.ts`.
- Log only through `src/lib/log.ts`. A request line holds the request id, the route pattern, the result code and the
  timing: never a name, an id, a body, a query string, a database statement or a hash of a name.
- Errors go to `reportError` (`src/lib/errorReport.ts`), which keeps an error's name, code and stack frames only.
- The canary (`src/test/canary.ts`) fails a test when a marker, or its hash, reaches a log, stdout, stderr or an error
  report.
