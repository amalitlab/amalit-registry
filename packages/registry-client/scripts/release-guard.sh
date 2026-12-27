#!/usr/bin/env bash
# Release guard for the publish workflow (amalit-registry#17), modelled on urn-lib-js's.
#
# Usage: packages/registry-client/scripts/release-guard.sh <tag>
#
# Run in a checkout of the tagged commit whose origin/main has been fetched. Refuses, with a non-zero exit and a reason on
# stderr, unless:
#   1. the tag is exactly "registry-client-v" + a plain X.Y.Z version (no leading zeros),
#   2. the tag equals "registry-client-v" + the version in packages/registry-client/package.json at that commit, and
#   3. the tagged commit is an ancestor of origin/main.
# An annotated and a lightweight tag are alike: the tag is resolved to its commit before any check. The repository also holds the
# registry, which is not published, so only this tag pattern ever publishes.
set -euo pipefail

prefix="registry-client-v"
tag="${1:-}"
if [[ -z "$tag" ]]; then
  echo "release-guard: no tag given" >&2
  exit 2
fi

if [[ ! "$tag" =~ ^registry-client-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "release-guard: tag '$tag' is not ${prefix} + a plain X.Y.Z version" >&2
  exit 1
fi

commit="$(git rev-parse --verify --quiet "refs/tags/${tag}^{commit}")" || {
  echo "release-guard: tag '$tag' does not resolve to a commit" >&2
  exit 1
}

if [[ "$(git rev-parse HEAD)" != "$commit" ]]; then
  echo "release-guard: the checkout is not the tagged commit ($commit)" >&2
  exit 1
fi

version="$(node -p "JSON.parse(require('fs').readFileSync('packages/registry-client/package.json','utf8')).version")"
if [[ "$tag" != "${prefix}${version}" ]]; then
  echo "release-guard: tag '$tag' does not match the package version '${version}' (expected ${prefix}${version})" >&2
  exit 1
fi

if ! git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null; then
  echo "release-guard: origin/main is not fetched; cannot prove the tag is on main" >&2
  exit 1
fi
# Exit 0 = ancestor, 1 = not an ancestor, anything else = git itself failed: the operator fixes the checkout, not the commit.
rc=0
git merge-base --is-ancestor "$commit" refs/remotes/origin/main || rc=$?
if [[ "$rc" -eq 1 ]]; then
  echo "release-guard: commit $commit (tag '$tag') is not on main" >&2
  exit 1
elif [[ "$rc" -ne 0 ]]; then
  echo "release-guard: git could not check ancestry against origin/main (exit $rc); fix the checkout" >&2
  exit 3
fi

echo "release-guard: ok, $tag = ${prefix}${version} at $commit, on main"
