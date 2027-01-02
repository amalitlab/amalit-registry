# Runbook: deploying and operating the registry

The registry runs at `registry.amalit.ai`, on Amalit's servers in the United States (D-2026-12-25-011: it holds no personal data, so no
EU region is needed). This runbook is for the first deployment and for operating it. Lines marked **(operator)** are done by an
authorized Baragaun staff member on the host: a pull request that changes this file does not claim them done. Every line that rests on
an assumption about the host says **confirm on the host**: nobody who wrote this has seen it.

Nothing in this file is a secret: no key, no password, no real contact address. Keep it so.

The promise this deployment keeps is [`PROMISE.md`](./PROMISE.md); the host check ([The promise on this host](#the-promise-on-this-host)) is how
the operator confirms it holds on the host.

## By hand, once (operator)

1. **The database, on its own cluster (confirm on the host).** Statement logging, preloaded libraries, commit timestamps and the WAL
   archive are settings of a whole PostgreSQL cluster. If the registry shared a cluster with another service, that service's backups and
   settings would decide whether the promise holds. So the registry gets its own cluster. A managed PostgreSQL that keeps
   `pg_stat_statements` loaded makes the registry refuse to start in production: that is intended; report it, do not relax the check.
2. **Two database roles.** An **owner** role that runs the migrations, and the **service** role the registry runs as, which cannot
   change the schema: it owns nothing and has no `CREATE` on the schema (`pnpm check:host` proves it). The owner role's URL is
   `MIGRATE_DATABASE_URL`, used only by `scripts/docker-start.sh`; the service role's is `DATABASE_URL`.
3. **The database settings of U7** (no history of statements): `log_statement = none`, `log_min_duration_statement = -1`,
   `log_min_duration_sample = -1`, `log_transaction_sample_rate = 0`, `log_parameter_max_length_on_error = 0`,
   `log_error_verbosity = terse`, `track_commit_timestamp = off`, none of `pgaudit`, `auto_explain` or `pg_stat_statements` preloaded or
   installed, no logical replication slot and no publication of `handles` or `identities`. The list is in
   `src/lib/assertDatabaseKeepsNoHistory.ts` (R10); in production the registry refuses to start otherwise.
4. **The first registry key, in the KMS.** An AWS KMS key, ECDSA P-256 (`ECC_NIST_P256`), usage `SIGN_VERIFY`, key material made
   by the KMS (`Origin` `AWS_KMS`), so it **cannot be exported**. The registry signs only a SHA-256 digest with it. If the host uses
   another key service that is a change to `src/lib/signerKms.ts` behind the same interface; file it, do not widen the interface.
5. **DNS and a certificate** for `registry.amalit.ai`, and the proxy in front of the registry ([`deploy/nginx/registry.conf.example`](../deploy/nginx/registry.conf.example);
   adapt it to what runs on the host and keep its four properties: TLS, a log without the client address on the name and receipt
   routes, no body anywhere, and caching only for the two public `GET` routes). **Confirm on the host** which proxy it is.
6. **Clocks**: NTP on every host. The signed requests and the push tokens go by time (`pnpm check:host` compares the database clock with
   the host's).
7. **The proxy's log format and error log** ([Logs](#logs-operator)): the name and receipt locations have an access log without the client
   address, and an error log that is off or goes nowhere (nginx's error log cannot be reformatted: each entry carries the client address
   and the request line, so an upstream failure on `/v1/names/reserve` would record which server asked).
8. **The first server**, last: see [First deployment](#first-deployment).

## Settings

Every variable the code reads, from `src/config.ts`; nothing loads a `.env` file, the environment is the only source. A test keeps this
table equal to that list. "Production" says whether the production deployment sets it.

| Variable | Default | Production | Meaning |
|---|---|---|---|
| `DATABASE_URL` | required | set | The **service** role's database URL |
| `MIGRATE_DATABASE_URL` | unset | set | The **owner** role's URL, read only by `scripts/docker-start.sh` for `prisma migrate deploy`; unset before the server starts, so the server never holds it |
| `REGISTRY_PUBLIC_URL` | required | `https://registry.amalit.ai` | The registry's public address, no trailing slash; the `aud` of every signed request and the `iss` of every token |
| `PROMISE_URL` | `docs/PROMISE.md` of this repository | the published promise page | Served by `GET /v1/info` |
| `PORT` | `4100` | default | Listen port |
| `LOG_LEVEL` | `info` | default | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `NODE_ENV` | unset | `production` (the image sets it) | Anything but `development` or `test` counts as production: the software signer and plain-`http` server addresses are refused. Never `test`: the jobs do not start under it |
| `SIGNER` | `kms` | `kms` | `kms` signs through AWS KMS; `software` holds a key in the process: development only |
| `KMS_KEY_ID` | required with `SIGNER=kms` | set | The KMS key that signs; it must be the `current` row of `registry_keys` |
| `SOFTWARE_SIGNER_JWK` | required with `SIGNER=software` | never | A P-256 private JWK: the two-host test and development only |
| `TRUST_PROXY_HOPS` | `0` | the number of proxies in front | Must match, or the per-address limits count the proxy instead of the client |
| `RESERVATION_TTL_SECONDS` | `3600` | default | How long a reservation holds a name (1 to 3600) |
| `COMMIT_WINDOW_SECONDS` | `900` | default | The commit window (1 to 900) |
| `REISSUE_MAX_NOTES_PER_SERVER` | `10000` | default | During a reissue, the most `gone` and `orphaned` notes one server may hold, and, counted apart, the most `linked` notes (mismatches) it may leave once judged (`REISSUE_NOTE_LIMIT` past either; #144); the number of names a server presents as `held` is never capped, but one name takes at most 8 `held` notes from one server, and past that the code has another cause: raising this value does not help, the server has more than 8 different receipts for one name and its whole call is refused until it leaves some out (ask its administrator why). If an honest server hits the `gone`/`orphaned` cap (more than that many deleted accounts), the operator checks the server, raises the value and restarts the hosts, and the server presents the rest (it sends no `done` after the code), because a deleted name left unreported can come out `clean` for a thief. An honest server rarely leaves many `linked` mismatches: one past this cap more likely holds the exposed key, so check it before raising the value |
| `PUSH_INTERVAL_SECONDS` | `10` | default | How often the push holder wakes without a change |
| `PUSH_FAIL_FLAG_HOURS` | `24` | default | Hours of failing pushes before a `push-failing` event for that server |
| `PUSH_MAX_IN_FLIGHT` | `32` | default | Pushes in the air at once |
| `PUSH_ALLOW_PRIVATE_ADDRESSES` | `false` | never | `true` lets a `push_url` be `http:` and private: development only |
| `RESTORE_STATE` | `false` | only during a restore | The restore state ([Backups](#backups-operator)) |
| `LIMIT_PUBLIC_PER_MINUTE` | `60` | default | Public routes, by client address |
| `LIMIT_BAD_SIGNATURE_PER_MINUTE` | `30` | default | Refused signed requests, by client address |
| `LIMIT_SIGNED_PER_MINUTE` | `600` | default | Signed calls, by server |
| `LIMIT_RESERVE_PER_MINUTE` | `120` | default | `names/reserve`, by server |
| `LIMIT_CHECK_PER_MINUTE` | `20` | default | `names/check`, by server |
| `LIMIT_SUSPEND_PER_HOUR` | `60` | default | `identities/suspend`, by server |
| `LIMIT_SUSPENDED_PER_MINUTE` | `120` | default | `identities/suspended`, by server |
| `LIMIT_CHANGES_PER_MINUTE` | `60` | default | `identities/changes`, by server |
| `LIMIT_KEYS_PER_DAY` | `5` | default | Keys created for one server in 24 hours |
| `OPERATOR` | unset | set in the operator's shell | Who ran an `admin:` script (or pass `--actor`); a script refuses to run without one |

Also read, by the AWS SDK and not by the registry: `AWS_REGION` and the AWS credentials (the default credential chain) when
`SIGNER=kms`. Give the service the narrowest role that can call `GetPublicKey` and `Sign` on the one key (and `pnpm check:host` also
`DescribeKey`). A missing or malformed variable stops the boot with `config.invalid: <names>` and exit 1; it names variables, never a value.

## First deployment

Every step below is **(operator)** except where it names a test. The order matters: the registry's own boot checks first, then the retired
names, and only then the first server (the plan's order: the retired names of the platform are imported before its server joins, and the
first server joins alone).

1. **Build and start the image** with `DATABASE_URL` (the service role), `MIGRATE_DATABASE_URL` (the owner role), `REGISTRY_PUBLIC_URL`,
   `SIGNER=kms`, `KMS_KEY_ID`, `TRUST_PROXY_HOPS` and `NODE_ENV=production`. `scripts/docker-start.sh` runs the configuration check, then
   `prisma migrate deploy` as the owner role, then starts the service under the service role. Wait for `server.listening`.
2. **`GET /healthz`** answers `200`.
3. **The first registry key.** `pnpm admin:registry-key-add --kms-key-id <KMS_KEY_ID>` (as `OPERATOR=<you>`): the public half is read from the
   KMS and becomes `current`. **Restart and see the boot checks pass** (the signer is made and equals the `current` row: no
   `signer.unavailable`, no `signer.not_current`, no `database.keeps_history`).
4. **The host check.** `pnpm check:host`: every automatic line `PASS`, and read each `MANUAL` line against the host.
5. **Import the retired names**, before any server is approved: `pnpm admin:names-import --file <names.txt> --as retired` (and `--as reserved` for
   the reserved words), `--dry-run` first. The procedure and the file format are in [`docs/MIGRATION.md`](./MIGRATION.md).
6. **Add the first server**: `pnpm admin:server-add --id <id> --name <display name> --url <https address> --region <region> --prefix-code <code> --push-url <https address> --public-jwk <file>`,
   then `pnpm admin:server-approve --id <id>`, then `pnpm admin:server-set --id <id> --listed true` (and `--can-suspend true` for a server that
   may suspend). **The first server joins alone**: no other server is approved until its names are claimed.
7. **The smoke test, in two parts.** It signs as a server, so the operator never needs the real server's private key.
   - *The names (the first server's own key).* The first server's administrator runs it on that server's host, with that server's own key file:
     `pnpm smoke --registry https://registry.amalit.ai --server-id <first server id> --key-file <that server's key file>`, **without** `--push-port`
     (it prints `ok push: not run`: the real server's `push_url` is its real endpoint, and the smoke run must never push to it). It reserves,
     confirms and commits a name, verifies the receipt against the directory's keys and checks the name is `active`. One line per step, no name,
     no id.
   - *The push (a throw-away server of the operator's own), only after the first server has claimed its names* (until then the first server joins
     alone). Make a new key pair for it, `pnpm admin:server-add --id smoke-1 ... --push-url <https address of the operator's machine> --public-jwk <file>`,
     `pnpm admin:server-approve --id smoke-1`, `pnpm admin:server-set --id smoke-1 --can-suspend true` (not listed). In production a `push_url` must be
     `https:` and public, so put a TLS terminator on the operator's machine that forwards to the port the smoke run listens on (confirm on the host
     which machine and port). Then `pnpm smoke --registry https://registry.amalit.ai --server-id smoke-1 --key-file <its key file> --push-port <that port>`:
     it suspends the new identity, receives the pushed change, verifies it and lifts it. Afterwards revoke the throw-away server
     (`pnpm admin:server-revoke --id smoke-1 --confirm smoke-1`; note it, see [Backups](#backups-operator)). A pushed change goes to every joined
     server, so the real servers also receive that one suspension and its lift: it names the smoke run's own identity and is lifted at once.
   **Each run leaves one `active` name behind** (`smoke-` and 12 hex characters), and a retired name is never freed: never run it in a loop.
   The output of both runs is the evidence for the first deployment: keep it in the issue.

**Trying it first: the two-host test.** `deploy/two-hosts/run.sh` starts one PostgreSQL, two registry containers from one image behind a
load balancer with no sticky sessions, adds and approves a server, runs the smoke test and the contract suite through the load balancer, and
tears it down. Its containers use the software signer with one shared key, so they run with `NODE_ENV=development` (not `test`: the jobs, the
push among them, do not start under it, and not `production`: the software signer is refused there). That compose file is for tests only:
never run it as the registry.

## Operating

Every script is `pnpm admin:<name>`, run as `OPERATOR=<you>` from the service's directory with the service's `DATABASE_URL`. Each prints
`ok` or `failed: <reason>` and writes one `operator_events` row (except `stats`, `events`, `names-reserved` and `names-platform-holders`, which are read-only).

**Servers**
- `pnpm admin:server-add --id eu --name "Amalit EU" --url https://eu.example.com --region eu --prefix-code eu --push-url https://eu.example.com/registry/changes --public-jwk ./eu.jwk.json`
- `pnpm admin:server-approve --id eu` (a server is approved by Amalit by hand, one at a time)
- `pnpm admin:server-set --id eu --listed true --can-suspend true` (also `--claim-limit-per-day`, `--push-url`, `--name`, `--region`)
- `pnpm admin:server-suspend --id eu` and `pnpm admin:server-unsuspend --id eu`
- A server's daily claim limit (`--claim-limit-per-day`) is counted in memory on each host and settled across hosts once a minute: with more than one host it is exact per host and eventual across them (a server can pass it by a few claims for up to a minute). With one host, as at launch, it is exact.
- `pnpm admin:server-revoke --id eu --confirm eu` (revoke is for good; note it, see [Backups](#backups-operator))

**Server keys**
- `pnpm admin:server-key-replace --id eu --public-jwk ./new.jwk.json --revoke <kid,kid> --keep <kid>`: a stolen server key: add the new key, revoke the
  stolen one, then lift the suspensions the thief set (below).
- `pnpm admin:server-key-revoke --id eu --kid <kid>`

**The registry's key**
- `pnpm admin:registry-key-add --kms-key-id <id>`: the first key is `current`, a later one is `verify_only`.
- `pnpm admin:registry-key-rotate --kid <kid>`: routine rotation (the old key stays `verify_only`). Both key scripts refuse while a reissue runs (`reissue-running`).
- `pnpm admin:reissue-open --kms-key-id <new> --old-kms-key-id <old> --digest-kms-key-id <wrap> --confirm reissue`: opens a reissue after an exposure of the signing key (R14a). Before it: revoke the exposed hosts' credentials and disable the old KMS key for `Sign` (the script refuses unless `DescribeKey` says the old key is `Disabled` or `PendingDeletion`; the host role needs `kms:DescribeKey` on it, and the check proves it of the key you NAME); make the new signing key with a policy that grants only rebuilt hosts; make a symmetric wrapping key for this run, whose `Decrypt` goes to the rebuilt hosts only. It makes the new key `current`, the old one `reissue_only`, releases every pending name, and writes one event. Then restart every host with `KMS_KEY_ID` at the new key: a host that has not restarted signs nothing under the old key (receipts it made just before are dead and the claim is retried). Servers learn of the new key by one no-op push; a server behind on the feed gets 401 on pushes with old-key tokens until its next pull. The script proves the key you NAME is not enabled, not that it is the key the `current` row stands for: compare the ids before you run it. A server with no `push_url` is never sent the no-op and learns of the new key from the directory. While a run is open a server that does not answer the no-op also gets none of its real change pushes (the notice goes first); it catches up by pulling. Judging, issuing and the close are R14b.
- `pnpm admin:reissue-issue --judge`, `--list`, `--name <name> --server <id> --decision issue|refuse|keep`, or `--server <id> --all-linked --decision keep|refuse`: judges what the servers presented, lists the names under review, and records the operator's decision (R14b). See below.
- `pnpm admin:reissue-close --digest-kms-key-id <wrap> --confirm close [--accept-incomplete]`: ends a reissue (R14b). See below.

**Names and identities**
- `pnpm admin:name-reserve --word <w>` and `pnpm admin:name-unreserve --word <w>`; `pnpm admin:names-reserved` prints them (read-only). `pnpm admin:server-set --id <server> --can-claim-platform-roots true` names the one server that may claim `hadronmemory.com` and `amalit.ai` (none by default; set it before the platform server's backfill, `MIGRATION.md` step 4). `pnpm admin:names-platform-holders` lists the rows that match the platform's own names (`amalit.*`, `*.amalit.*`, `hadronmemory.com`), read-only: run it before the reservation goes live on a registry. Rows of a covered name in the state `active`, `pending` or `retired` keep answering as they do; a `reserved` (unconfirmed) row cannot be confirmed any more (the one exception: the flagged server confirming `hadronmemory.com` and `amalit.ai` as an organization), and a holder cannot move a covered name to another server (the move is a user-kind confirm, refused `NAME_TAKEN`) (#168).
- `pnpm admin:names-import --file <path> --as retired|reserved [--skip-invalid] [--dry-run]` (see [`MIGRATION.md`](./MIGRATION.md)).
- `pnpm admin:identity-block --id <identity id> --as suspended` (or `deleted`) and `pnpm admin:identity-unblock --id <identity id>`
  (note a block, see [Backups](#backups-operator)).
- `pnpm admin:suspension-lift --server eu --id <identity id>`: lifts one server's suspension of one identity.

**Restore (only in the restore state, see [Backups](#backups-operator))**
- `pnpm admin:feed-raise --to <n>`, `pnpm admin:name-restore --batch < names.txt`, `pnpm admin:identity-restore --id <identity id>`.

**Looking**
- `pnpm admin:stats`: the numbers. **`UNREACHABLE>24h` on a server's line** means its pushes have failed for more than 24 hours:
  contact that server's administrator. Whether to suspend or revoke it is the operator's decision; the registry does neither by itself.
- `pnpm admin:events --limit 200`: the newest operator events. Read them on the host; do not mail or paste them anywhere (an event of
  `identity-block` names an identity number, one of `name-reserve` a word).

**A stolen server key.** `server-key-replace` with the new key, `--revoke` the stolen kid(s), `--keep` the real one; then lift every suspension
the thief set with `pnpm admin:suspension-lift --server <id> --id <identity id>` (the thief's suspensions are the open ones from the stolen
key's time; find them with `pnpm admin:stats` and the server's own report).

**What a boot refusal means** (printed on stderr, exit 1, before the port opens; none carries a value):
- `config.invalid: <names>`: those variables are missing or wrong (see [Settings](#settings)).
- `database.keeps_history: <rule>, <rule>`: the database breaks a U7 rule of that name; fix the cluster setting (step 3 above). Do not relax the check.
- `signer.unavailable`: the KMS did not answer, or the key is not a P-256 signing key. Check the role's access and the key.
- `signer.not_current`: the KMS key is not the `current` row of `registry_keys`. Add it (`registry-key-add`) or point `KMS_KEY_ID` at the right key.
- `db.migrate_failed exit=<n> prisma=<code>` or `db.generate_failed ...`: the start script's migration step failed; the owner role's URL or the database is wrong.

### Reissue after a key exposure

The registry's signing key was exposed: someone other than the registry's hosts could call the KMS `Sign` of it. The reissue gives every
honestly held name a new receipt under a new key and ends the old key (plan R14, D-2026-12-25-007 as amended). It writes names beside
servers for as long as it runs (the planned exception of `docs/PROMISE.md`), and deletes all of it at the close. Five steps, in this order:

1. **Cut the signing access, then open.** Revoke the exposed hosts' credentials and disable the old KMS key for `Sign`; make the new signing
   key with a policy that grants only rebuilt hosts; make a symmetric wrapping key for this run whose `Decrypt` goes to the rebuilt hosts
   only. Then `pnpm admin:reissue-open --kms-key-id <new> --old-kms-key-id <old> --digest-kms-key-id <wrap> --confirm reissue`, and restart
   every host with `KMS_KEY_ID` at the new key (the open's own output lists the checks).
2. **Servers present.** Each joined server sends what it holds (`held`), the names it deleted (`gone`) and those whose holder is `revoked`
   (`orphaned`), then `done`. After `done` a server still sends `held` for a name it stores during the run, under the NEW key only, until
   the judging; everything else after `done` is refused. **A suspended server is lifted or revoked before the judging**: the judging refuses while one is
   `suspended`. Wait for an unreachable server, or restore it, rather than revoke it mid-run when you can: every name only it held is then
   presented by nobody (see the gap below).
3. **Judge.** `pnpm admin:reissue-issue --judge`, once every joined server is done (it names those that are not). It prints the names
   clean and under review, and per server its notes, how many of its held notes are under a key other than the exposed one, and the
   reasons; a server whose review count stands out flooded the notes. The judging closes the window of step 2. It may run for minutes on a
   large run (its transaction is given 15).
4. **Issue and review.** Servers send `held` again and get a new receipt for each clean name (they may ask again; every answer is valid).
   They also send `linked`, the old-key receipts they store for accounts they received by link, and act on each answer (`matches`, `pending`,
   `review`, then `keep` or `refuse`), then `linkedDone` once none is `pending`. Meanwhile `pnpm admin:reissue-issue --list` prints the cases
   under review (name, server, kind, reasons; never an id), and `--name <name> --server <id> --decision issue|refuse|keep` settles one;
   `--server <id> --all-linked --decision keep|refuse` settles every open `linked` case of one server at once. The list is printed to your
   terminal only: do not paste it anywhere that keeps it. The decision is yours; the script only records it (one event row, no name).
   `--name` puts the name in your shell history and, while the command runs, in the host's process list: run these commands with shell
   history off (for example a leading space with `HISTCONTROL=ignorespace`, or `set +o history`) on a host no one else is logged into.
   Org receipts carry no person's id, so the judging tells them apart by name and server only: two different orgs presented under one
   name by one server read as one id and come out `clean`. Which org holds the name is that server's to say.
   `issue` is refused, and the case stays open, when that server's notes for the name are all under another key than the exposed one
   (`reissue-no-exposed-note`: its receipt is still good), when another server already has the name (`reissue-name-held-elsewhere`), or
   when the same person's id was already settled `issue` for another name, or is held for another name under another key
   (`reissue-id-has-name`: one id has one name). Decide those by
   `refuse`. A decision you replace later cannot take back a receipt a server has already fetched.
5. **Close.** **Every server must have fetched its new receipts and asked again for its `linked` answers BEFORE the close. A name whose
   server has not fetched its new receipt keeps only a receipt under the revoked key, which fails everywhere, and there is no way back:
   `rehome` (R15) needs a receipt under a key that is not revoked, and a later reissue does not take receipts under a revoked key. Wait for
   the servers.** Then `pnpm admin:reissue-close --digest-kms-key-id <wrap> --confirm close`. It refuses while a `linked` case is open and
   while a joined server has not sent `linkedDone`; `--accept-incomplete` closes anyway, lists those servers and records them in one event
   row. `linked` is named in `docs/PROMISE.md`; a joined server sends it once it runs the server side (amalit-server#8989), so
   `--accept-incomplete` is needed only while some joined server does not have it yet, and only for those servers. The close revokes the
   old key, deletes every note, done list and the run (with the encrypted digest key), then disables the wrapping key and schedules its
   deletion in 7 days, longer than the 3-day backup window, so no backup's copy of the run can be opened after that. If the KMS refuses that
   step the script prints `failed: digest-key-not-disabled` and the two commands to run by hand; run them: **the reissue is not over until
   the wrapping key is disabled.** Nobody enables the wrapping key again or cancels its deletion. The revocation and the deletion commit before the KMS calls: if the
   script dies between the two (a crash, a lost connection), the run is gone, a second `reissue-close` answers `reissue-not-open`, and
   nothing prints the two commands. Then disable the wrapping key you passed as `--digest-kms-key-id` and schedule its deletion in 7 days
   by hand (`aws kms disable-key --key-id <wrap>`, `aws kms schedule-key-deletion --key-id <wrap> --pending-window-in-days 7`). It prints how many names stayed without
   a good receipt (no server can use a receipt for them). It does not count names whose new receipt was ready but never fetched: the
   registry keeps no record of what it issued, so a count of 0 does not mean every server has its receipt.

After the close:
- **Every chain ends.** A link's hops name the receipt it was made from; an old receipt now fails everywhere, so people link again from
  the holder.
- **No way back for a name left without a good receipt.** That includes every name whose holder was already `revoked` when the run
  opened and whose receipt is under the exposed key: only a holder gets a new receipt. (With a receipt under another key that is still
  valid, `rehome` still works.) The person keeps their account on the server, but cannot rename it or link it to another
  server. Whether to build a way back is a product decision outside the reissue.
- **Compare `identity_changes` with a backup** from before the exposure: whoever held the key could sign changes, and the feed cannot tell a
  forged suspension or lift from a real one. Restoring a forged or lost suspension is an operator step outside the reissue.
- **The gap the plan names:** a forged receipt for a name whose holder is `revoked` collides with nothing if no honest server stores that
  name. The same holds for any name no honest server presents, for example every name of a server you revoked mid-run: a receipt forged
  before the cut does not expire, comes out `clean` and gets a new receipt. Waiting for or restoring a server narrows it.
- The registry's `jwks.json` is served with `max-age=300`, so a third party that verifies from the JWKS may still accept the exposed key for
  up to 5 minutes after `reissue-open`. The exposed key also still shows as `current` in a directory copy fetched before `reissue-open`:
  expect forged changes to be applied until the servers refetch.

Rehome (R15) has its own section when it is built.

### Rehome (operator)

Emergency only, never part of the first deployment. It gives a person a new holder server when their holder X is revoked or gone: a joined
server B presents X's receipt with the chain of hops B stored, the operator judges each name, and the registry issues a new receipt with the same
name and id and B as holder. It is the planned exception to the promise that `docs/PROMISE.md` names: while a run is open the registry keeps a
name beside the server that presented it, and deletes all of it at `rehome-close`. One X at a time.

1. **Revoke X first**, if it is only gone: `pnpm admin:server-revoke --id <X>`. The revocation time is the line every hop and every stored
   chain is judged against (only a chain B stored before it counts).
2. `pnpm admin:rehome-open --server <X> --actor <you>`. It refuses a server that is not revoked (`server-not-revoked`) and a second run
   (`rehome-already-open`). Outside a run the route answers `REHOME_CLOSED`, and so it does for a user's receipt that verifies but whose holder is not X (the answer never says whose run is open). **If a server's admin reports `REHOME_CLOSED` while you have a run open, check that the run was opened for the server their people's receipts name** (`rehome-open --server <X>`); the registry will not say. If it was opened for the wrong server, `pnpm admin:rehome-close --confirm close` (it deletes the run and every note) and then `pnpm admin:rehome-open --server <the right one> --actor <you>`.
3. Tell the admins of the servers that took X's people in: each person signed in there asks B to present (`POST /v1/receipts/rehome`). B is
   answered `noted` (waiting for you), `review` (the name came from two servers) or `refused`.
4. `pnpm admin:rehome-issue --list` prints name, server and verdict. It writes no event. **Check each case with B's admin before you approve:**
   a hop made later with X's stolen key can be backdated, and the registry cannot tell it from a real one. `rehome-issue` is always your
   judgement and never automatic.
5. `pnpm admin:rehome-issue --name <name> --server <B> --decision approve|refuse`. `approve` makes every other server's note for the name
   `refused`; a name from two servers stays in `review` until you decide. `--all-single` approves every `noted` name that came from one server
   in one event (and leaves a name from two servers in review). It needs `--expect <total>`, the `total` line `--list` printed, and refuses
   (`rehome-notes-changed`) if a note arrived since: list again and look at the new ones. Use it only when you checked them all as in step 4.
   **An approval is final for the run:** once a name is approved, a refusal or an approval of another server is refused (`rehome-name-settled`),
   because the server may already hold its new receipt, which cannot be taken back.
6. B calls again and, for an approved name, receives the new receipt. It stores it; from then on the person renames or links onward from B (X's
   old receipt answers `RECEIPT_STALE` after B's rename).
7. When the servers are done: `pnpm admin:rehome-close --confirm close` deletes every note and the run. After it the registry keeps no record
   that a rehome happened for a name: only the receipts the servers hold show it.

**When a rehome cannot help.** (a) A person whose receipt is under the exposed key of a reissue: during and after the reissue the answer is
`RECEIPT_INVALID` (anyone with that key could have forged the receipt); they need a new name, the old one stays taken. (b) A person whose chain has a hop signed with a key
of X that was revoked **before** X was (or a key of X with no revocation time): the hop is refused, because that key was distrusted already and a
hop's time is the key holder's word; they need a new name, the old one stays taken. (c) A name noted in an earlier run of the same X: the close deletes the notes, so the
registry cannot tell a second run for the same X from a first. Do not open one for an X you have already rehomed unless you mean it.

Every script writes one `operator_events` row with a server id and never a name. A refusal prints `failed: <reason>` and writes nothing. The
migration is additive (two new tables), so the previous image works against it.

## Backups (operator)

Daily snapshots of the database and a WAL archive, **each kept 3 days**, never longer, and the same for any disk or machine snapshot of the
host (D-2026-12-25-001 and U13: the promise says backups are kept 3 days). Confirm on the host that a lifecycle rule deletes each at 3 days.

**Before a restore, keep a record outside the database.** The restore loses everything after the point restored to, including the table of
operator events (`operator_events` is in the same database, so it is lost with the rest). Each time the operator runs a script that revokes
a server or a key (`server-revoke`, `server-key-revoke`, `server-key-replace --revoke`) or blocks an identity (`identity-block`), the operator
notes it in **a record kept outside the database**: a private ticket of the operator team, not on the registry host. A note is one line: the
time, the action, and the server or key (a public thumbprint or a server id). For a block it is the identity number alone, never a name. Each
note is deleted after 3 days, when no backup from before it is left.

**After a restore**, in this order. Until the last step is done, the registry stays closed to servers.

1. **Close the registry to servers.** Start every host with `RESTORE_STATE=true`. In this restore state `POST /v1/names/check` still answers
   joined servers, and every other signed route answers `503` (`names/reserve`, `names/confirm`, `names/commit` and the rest are refused; the
   public routes stay open). The push does not run in it. Check that each host answers `503` to a signed route other than `names/check`.
2. **The window.** It runs from the point restored to: minutes with the WAL archive working, up to a day back (to the last snapshot) if the
   archive is lost too. For this window D-2026-12-25-001 ("no name is taken twice") rests on these steps, not on the database.
3. **Raise the feed number, before anything is re-applied.** Compare `feed_state.last_seq` with the positions the servers report (a position
   above `last_seq` means changes were lost). Then run
   `RESTORE_STATE=true OPERATOR=<you> pnpm admin:feed-raise --to <n>` with `<n>` the highest reported position plus 1,000,000 (the margin
   covers a server that was offline and did not answer). A suspension re-applied after the restore would otherwise get a number a server has
   already passed, and that server would skip it. The script only moves the number up and only in the restore state. Afterwards
   `pnpm admin:stats` shows every server as behind until the next change is sent or the server pulls the feed: that is expected.
4. **Re-apply what was lost, from the record kept outside the database**: the revoked servers and keys and the operator blocks, then the
   missing suspensions: the operator re-applies the missing suspensions (`identity-block`, `server-revoke`, ...) from that record and from
   the servers' reports. Never from `operator_events`: the restore lost exactly those rows.
5. **Names.** Each joined server runs `names/check` on the names it confirmed since the restored point and reports to the operator any that
   answer `free`. The operator puts each back with `pnpm admin:name-restore --batch < names.txt` (`<name>` or `<name> <old name>` for a
   rename: the old name is retired again in the same step, so one person never holds two live names), all names in one pass.
6. **Identity numbers.** Each server reports the identity numbers it received since the restored point **in a separate list**,
   **never beside a name** (U10). The operator adds them with `pnpm admin:identity-restore --id <identity id>`, in a second pass. A number that is missing from
   `identities` could not be suspended.
7. **The servers' reports go only where they can be deleted, and are deleted once names and numbers are back**: the operator's private ticket, or
   a file on the operator's own machine that is then removed; never a mail thread or a shared channel. That is why the promise page needs no
   change: a report that names which server took a name is the one thing the registry promises not to keep.
8. **Reopen**: restart every host without `RESTORE_STATE`. The push resumes and delivers each change from each server's position.

## Logs (operator)

Application and proxy logs are **kept 14 days**, then deleted (D-2026-12-25-011, U4). The registry's own request line holds a request id, the route
pattern, the result code and the timing, plus the calling server except on `/v1/names/*` and `/v1/receipts/*`: never a name, an id, a body or
a query string. The proxy's access log for `/v1/names/` and `/v1/receipts/` has no client address; its error log for those locations is off or
goes nowhere; no body is logged anywhere. Set the proxy's body buffer at least as large as the largest body the registry accepts, so no body
is written to a temporary file. Nothing in front of the registry (a proxy, a load balancer, a content network) records bodies, and none caches
anything but `GET /v1/servers` and `GET /.well-known/jwks.json` (U8).

## Monitoring

The plan asks for monitoring and leaves the tool to the builder. This is a choice, not in the plan: an outside probe of `GET /healthz` every
minute; a daily cron on the host that mails the operator the output of `pnpm admin:stats` and, of the events, only
the time, the action and the count (for example `psql "$DATABASE_URL" -Atc "select date_trunc('hour', created_at), action, count(*) from operator_events where created_at > now() - interval '1 day' group by 1, 2 order by 1"`),
never the event rows themselves, which can name an identity number or a word. During a reissue a repeated refusal of one server (`reissue-refused`) raises the `count` in the detail of its first row instead of adding rows, so this hourly count shows it once: read that row's `count`. Alerts on a failed probe, on a boot refusal and on an
`operator_events` row with the action `push-failing`. No request data goes to any monitoring service.

## The promise on this host

Run `pnpm check:host` on the host and fill this in; the registry is not live until every line is checked.

- [ ] The settings of U7 hold (`database-history` PASS)
- [ ] The service role cannot change the schema (`service-role` PASS)
- [ ] The signer signs a digest that verifies with the `current` registry key (`signer` PASS)
- [ ] The KMS key is P-256, sign-only, made by the KMS, enabled (`kms-key` PASS)
- [ ] The database and host clocks differ by under 2 seconds (`clock` PASS)
- [ ] Logs are kept 14 days (`log-retention`, manual)
- [ ] The WAL archive, the snapshots and any disk or machine snapshot are kept 3 days (`backup-retention`, manual)
- [ ] No client address and no body in the proxy's access or error log for `/v1/names/*` and `/v1/receipts/*` (`proxy-log-content`, manual)
- [ ] The proxy caches only the public `GET` routes (`proxy-caching`, manual)
- [ ] `pnpm smoke` against `https://registry.amalit.ai` passed (kept in the issue)

Date: ____________  Operator: ____________
