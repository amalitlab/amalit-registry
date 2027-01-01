# Releasing `@amalit/registry-client`

The package lives in `packages/registry-client/` and is published to npm by `.github/workflows/publish.yml` (npm trusted publishing
by OIDC: there is no npm token anywhere). This repository also holds the registry, which is not published; only a tag named
`registry-client-vX.Y.Z` starts the workflow.

**The first publish is a person's.** Nobody and nothing publishes before the one-time setup below is done and the owner has chosen to
release. A pull request that changes the package does not publish it.

## One-time setup (a human with npm rights)

1. On npm, for the package `@amalit/registry-client` (create it with the first publish, or reserve the name): Settings, Trusted
   Publisher, GitHub Actions: organization `amalitlab`, repository `amalit-registry`, workflow filename `publish.yml`, environment
   `npm-publish`. npm does not check these when they are saved. **Do not rename `publish.yml` afterwards**: npm matches its name.
   npm also compares the package's `repository.url` with the repository the workflow's token comes from:
   `packages/registry-client/package.json` names `git+https://github.com/amalitlab/amalit-registry.git` (directory
   `packages/registry-client`), and `check-pack.mjs` refuses a pack whose manifest does not (#153). Without the Trusted Publisher
   setting, or with a manifest that does not match, the publish step fails with `npm error code ENEEDAUTH` (as every run before 0.1.4
   did).
2. On GitHub, in the repository's settings, the environment `npm-publish`: add the protection the owner wants (required reviewers, a
   restriction to tags). It is created unprotected on first use.
3. In every server that installs the package (amalit-server), pin an exact version (`"@amalit/registry-client": "0.1.0"`) and list the
   package under `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`, as `@amalit/urn-lib-js` is.

## Each release

1. Bump `version` in `packages/registry-client/package.json` (semver; the vectors and the formats are the contract: a change to what
   a verifier accepts or refuses is at least a minor version, and the vectors in `vectors/` change in the same pull request).
2. Merge the bump to `main` through a pull request. `pnpm --filter @amalit/registry-client build && (cd packages/registry-client && npm pack --dry-run)` shows what will be published: `dist` and `vectors` only.
3. Tag the merge commit and push the tag:
   ```
   git fetch origin main && git switch --detach origin/main
   git tag registry-client-v0.1.0
   git push origin registry-client-v0.1.0
   ```
   The tarball is also checked from inside (`packages/registry-client/scripts/check-pack.mjs`): it fails unless every file the tarball's own `package.json` names (`main`, `types`, every `exports` target) is listed. Version 0.1.0 reached npm without `dist/` because nothing looked; a version is never reused, so 0.1.2 replaced it. A publish by hand runs the same check (`prepublishOnly` builds first), but the supported path is the tag.
4. Watch the `publish` run. Job `verify` checks that the tag equals `registry-client-v` and the package's version and that the commit is
   on `main` (`packages/registry-client/scripts/release-guard.sh`), installs with the lockfile, type-checks, tests, builds and packs;
   job `publish` then publishes that tarball with `npm publish --ignore-scripts`, with the OIDC permission and no repository code.
5. Check `npm view @amalit/registry-client version`, then update the servers' pins.

Do not publish from a laptop, and do not push a tag for a commit that is not on `main`: the guard refuses it.
