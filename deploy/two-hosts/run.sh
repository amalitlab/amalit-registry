#!/usr/bin/env bash
# The two-host test (R12, amalit-registry#20): two registry containers behind a load balancer with no sticky sessions, one PostgreSQL.
# It makes throw-away keys, starts the stack, adds and approves the servers, runs `pnpm smoke` and the contract suite THROUGH the load
# balancer, checks that both containers served requests, checks that the proxy writes no client address for a name route, and tears the
# stack down. TEST ONLY: it uses the software signer (see docker-compose.yml). Needs docker with compose, curl, pnpm and node on the host,
# and the repository's dependencies installed (`pnpm install`, `pnpm prisma generate`, `pnpm build:client`).
set -euo pipefail
cd "$(dirname "$0")/../.."

export COMPOSE_PROJECT_NAME=regtwo
COMPOSE="docker compose -f deploy/two-hosts/docker-compose.yml"
WORK=$(mktemp -d)
BASE=http://localhost:8080

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "== the run failed (status $status): the last log lines of every container" >&2
    $COMPOSE logs --no-color --tail 60 >&2 || true
  fi
  docker rm -f "${COMPOSE_PROJECT_NAME}-client" >/dev/null 2>&1 || true
  $COMPOSE down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORK"
  exit "$status"
}
trap cleanup EXIT

step() { echo "== $*"; }
die() { echo "FAIL: $*" >&2; exit 1; }
admin() { $COMPOSE exec -T registry-a pnpm -s "admin:$1" "${@:2}"; }

step "keys (throw-away)"
pnpm -s tsx deploy/two-hosts/gen-keys.ts "$WORK"
SOFTWARE_SIGNER_JWK="$(cat "$WORK/signer.jwk")"
export SOFTWARE_SIGNER_JWK

step "build and start: one database, two registry containers, a push target, the load balancer"
$COMPOSE up -d --build

step "wait for the load balancer to answer /healthz (both hosts healthy)"
ready=""
for _ in $(seq 1 90); do
  if curl -fsS "$BASE/healthz" >/dev/null 2>&1; then ready=yes; break; fi
  sleep 2
done
[ -n "$ready" ] || die "the registry did not answer /healthz in 3 minutes"

step "add and approve the servers"
$COMPOSE cp "$WORK/smoke.pub.jwk" registry-a:/tmp/smoke.pub.jwk
$COMPOSE cp "$WORK/sink.pub.jwk" registry-a:/tmp/sink.pub.jwk
admin server-add --id smoke --name Smoke --url http://smoke.example.test --region us --prefix-code smk \
  --push-url http://host.docker.internal:9100/push --public-jwk /tmp/smoke.pub.jwk
admin server-approve --id smoke
admin server-set --id smoke --listed true --can-suspend true
# A second joined server whose push target is a container of the stack: it must receive the pushes too.
admin server-add --id sink --name Sink --url http://sink.example.test --region us --prefix-code snk \
  --push-url http://push-target:9000/push --public-jwk /tmp/sink.pub.jwk
admin server-approve --id sink

step "the smoke run through the load balancer"
pnpm -s smoke --registry "$BASE" --server-id smoke --key-file "$WORK/smoke.jwk" --push-port 9100

step "the contract suite through the load balancer"
# One case is left out, on purpose: "the daily claim limit counts at the reserve". Each host counts claims in memory and settles with the
# others once a minute (plan A10, D-2026-12-25-009 as amended: "the limit holds across hosts after their flushes"), so with two hosts the
# limit is exact per host and eventual across them: a run through a round-robin balancer cannot see CLAIM_LIMIT_REACHED on the third claim.
# The single-host run (src/test/contract.test.ts) keeps that case.
REGISTRY_URL="$BASE" CONTRACT_DATABASE_URL=postgresql://registry:registry@127.0.0.1:5433/registry \
  pnpm -s vitest run --config deploy/two-hosts/vitest.config.ts --testNamePattern '^(?!.*the daily claim limit counts at the reserve)'

step "both containers served requests of the runs (the registry's own request lines: one per request; health checks do not count)"
for host in registry-a registry-b; do
  # Only the routes the smoke and contract runs call (/v1/...): the containers' own /healthz checks also leave a request line on each host.
  served=$($COMPOSE logs --no-log-prefix "$host" | grep -c '"route":"/v1/' || true)
  echo "$host served $served requests"
  [ "$served" -gt 0 ] || die "$host served no request: the load balancer is not spreading them"
done

step "the push target of the stack received the pushed changes"
pushes=$($COMPOSE logs --no-log-prefix push-target | grep -c '^push POST' || true)
echo "push-target received $pushes pushes"
[ "$pushes" -gt 0 ] || die "the push target received nothing"

step "the proxy writes no client address for a name route, even when the upstream fails"
NET="${COMPOSE_PROJECT_NAME}_default"
docker run -d --rm --name "${COMPOSE_PROJECT_NAME}-client" --network "$NET" nginx:1.27-alpine sleep 600 >/dev/null
client() { docker exec "${COMPOSE_PROJECT_NAME}-client" sh -c "$1"; }
CLIENT_IP=$(client 'hostname -i' | tr -d ' \r\n')
[ -n "$CLIENT_IP" ] || die "could not learn the test client's address"
$COMPOSE stop registry-a registry-b >/dev/null
# Name routes first, with both upstreams down (nginx would log the failure with the client's address in its error log).
client 'wget -q -O /dev/null --header "Content-Type: application/json" --post-data "{\"names\":[\"x\"]}" http://lb/v1/names/check || true'
client 'wget -q -O /dev/null http://lb/v1/receipts/x || true'
# The registry serves these routes in any letter case: the same address-free log must take them.
client 'wget -q -O /dev/null --header "Content-Type: application/json" --post-data "{\"names\":[\"x\"]}" http://lb/V1/NAMES/check || true'
client 'wget -q -O /dev/null http://lb/v1/Receipts/x || true'
sleep 1
if $COMPOSE logs --no-log-prefix lb 2>&1 | grep -F "$CLIENT_IP" >/dev/null; then
  die "the load balancer's own output holds the client address after a name-route request"
fi
$COMPOSE exec -T lb sh -c 'test -s /var/log/nginx/registry-names.log' || die "the name-route access log is empty: the request was not logged at all"
if $COMPOSE exec -T lb sh -c 'cat /var/log/nginx/registry-names.log' | grep -F "$CLIENT_IP" >/dev/null; then
  die "the name-route access log holds the client address"
fi
# The control, from the same client: a route the general log records WITH the address, so the search above could have found one.
client 'wget -q -O /dev/null http://lb/v1/info || true'
sleep 1
$COMPOSE exec -T lb sh -c 'cat /var/log/nginx/registry-access.log' | grep -F "$CLIENT_IP" >/dev/null \
  || die "control failed: the general access log should hold the client address of a non-name route (the search cannot find an address)"

echo "two hosts: ok"
