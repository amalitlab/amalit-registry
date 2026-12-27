#!/bin/sh
# The image's start: generate the Prisma client, apply the migrations, then start the server.
#
# The migrations run with MIGRATE_DATABASE_URL (the owner role) when it is set, else with DATABASE_URL; the owner
# credential is then unset, so the server never holds it. Nothing here prints a database URL: the output of
# `prisma generate` and `prisma migrate deploy` can hold one, so it goes to a private file that is deleted, and a
# failure is reported by its step, its exit status and an allowlisted Prisma error code only.
set -eu

# The server's own configuration check first, so a refused configuration runs no migration. It names the variables,
# never a value.
node --import tsx -e "import('./src/config.ts').then((m) => m.loadConfigOrExit(process.env))"
migration_url=${MIGRATE_DATABASE_URL:-$DATABASE_URL}
unset MIGRATE_DATABASE_URL

saved_umask=$(umask)
umask 077
setup_log=$(mktemp "${TMPDIR:-/tmp}/registry-start.XXXXXX")
umask "$saved_umask"
trap 'rm -f "$setup_log"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_setup() {
  step=$1
  url=$2
  shift 2
  if DATABASE_URL="$url" "$@" >"$setup_log" 2>&1; then
    return 0
  else
    status=$?
    code=$(sed -n 's/^Error: \(P[0-9][0-9][0-9][0-9]\).*$/\1/p' "$setup_log" | head -n 1)
    echo "$step exit=$status prisma=${code:-unknown}" >&2
    exit 1
  fi
}

run_setup db.generate_failed "$DATABASE_URL" pnpm prisma generate
run_setup db.migrate_failed "$migration_url" pnpm prisma migrate deploy
unset migration_url
rm -f "$setup_log"
trap - EXIT INT TERM

# exec: the server is the container's main process and receives its SIGTERM.
exec pnpm tsx src/index.ts
