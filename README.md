# amalit-registry
Amalit's global name registry: unique handles and org names across servers, identities, joined servers and the server list

The service's public promise is [`docs/PROMISE.md`](docs/PROMISE.md). The plan is
[amalitlab/amalit-registry#1](https://github.com/amalitlab/amalit-registry/issues/1).

## Develop

You need Node 22, pnpm 11 (`corepack enable`) and PostgreSQL.

```sh
pnpm install
pnpm prisma generate          # needs DATABASE_URL set; it does not connect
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
| `NODE_ENV` | unset | `production` turns on the production-only refusals of later slices |

A missing or malformed variable stops the boot with `config.invalid: <names>` on stderr and exit code 1. It names the
variables, never a value.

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

```sh
pnpm prisma migrate deploy    # applies prisma/migrations to DATABASE_URL
DATABASE_URL=postgresql://… REGISTRY_PUBLIC_URL=http://localhost:4100 pnpm dev
curl -s localhost:4100/healthz ; curl -s localhost:4100/v1/info
```

`pnpm build` compiles to `dist/` and `pnpm start` runs it. The Docker image (`docker build -t amalit-registry .`)
generates the client and applies the migrations when it starts (`scripts/docker-start.sh`), using `MIGRATE_DATABASE_URL`
for the migrations when it is set.

## Rules every change keeps

- Every failure answers `{"error":{"code":"<CODE>"}}` and nothing else; codes are in `src/lib/errors.ts`.
- Log only through `src/lib/log.ts`. A request line holds the request id, the route pattern, the result code and the
  timing: never a name, an id, a body, a query string, a database statement or a hash of a name.
- Errors go to `reportError` (`src/lib/errorReport.ts`), which keeps an error's name, code and stack frames only.
- The canary (`src/test/canary.ts`) fails a test when a marker, or its hash, reaches a log, stdout, stderr or an error
  report.
