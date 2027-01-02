# Releasing `@amalit/registry-client`

The package lives in `packages/registry-client/` and is published to npm by `.github/workflows/publish.yml` (npm trusted publishing
by OIDC: there is no npm token anywhere). This repository also holds the registry, which is not published; only a tag named
`registry-client-vX.Y.Z` starts the workflow. The workflow **stages** the version (`npm stage publish`); it goes live only when a
maintainer approves it on npmjs.com (#163).

**The first publish is a person's.** Nobody and nothing publishes before the one-time setup below is done and the owner has chosen to
release. A pull request that changes the package does not publish it.

**The tag and the approval are Holger's.** Pushing a `registry-client-v*` tag and approving the staged version on npmjs.com are his
acts. No agent pushes a release tag, approves or rejects a staged version, re-runs a publish run, or runs a publish or a staging,
dry or not.

## One-time setup (a human with npm rights)

1. On npm, for the package `@amalit/registry-client` (create it with the first publish, or reserve the name): Settings, Trusted
   Publisher, GitHub Actions: organization `amalitlab`, repository `amalit-registry`, workflow filename `publish.yml`, environment
   `npm-publish`. Allow `npm stage publish` and leave "Allow npm publish" unticked, as npm recommends: the workflow only stages, and
   a direct publish through the Trusted Publisher is refused with `E403 … OIDC permission denied`. npm does not check these when
   they are saved. **Do not rename `publish.yml` afterwards**: npm matches its name.
   npm also compares the package's `repository.url` with the repository the workflow's token comes from:
   `packages/registry-client/package.json` names `git+https://github.com/amalitlab/amalit-registry.git` (directory
   `packages/registry-client`), and `check-pack.mjs` refuses a pack whose manifest does not (#153). Without the Trusted Publisher
   setting the publish step fails with `npm error code ENEEDAUTH`, as every run up to `registry-client-v0.1.3` did.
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
   The tarball is also checked from inside (`packages/registry-client/scripts/check-pack.mjs`): it fails unless every file the tarball's own `package.json` names (`main`, `types`, every `exports` target) is listed. Version 0.1.0 reached npm without `dist/` because nothing looked; a version is never reused, so 0.1.2 replaced it. `prepublishOnly` runs the same check on a pack made in a checkout; releases go only through the tag and the staging.
4. Watch the `publish` run. Job `verify` checks that the tag equals `registry-client-v` and the package's version and that the commit is
   on `main` (`packages/registry-client/scripts/release-guard.sh`), installs with the lockfile, type-checks, tests, builds and packs;
   job `publish` checks that its npm has `npm stage publish` (the step prints the npm version and the command's usage), then stages
   that tarball with `npm stage publish --ignore-scripts --provenance`, with the OIDC permission and no repository code. The run's log ends
   with `+ @amalit/registry-client@X.Y.Z (staged with id <stage id>)`. Nothing is public yet.
   A version lower than one already **published** is staged under the dist-tag `older-than-latest`, so it cannot take `latest`.
   The check sees published versions only: a higher version that is staged and not yet approved does not count, so two staged
   versions can both carry `latest`. **Approve staged versions in ascending order**; the last one approved holds `latest`.
   `npm help stage` ("Key behaviors") says staged and published versions share one index and that a publish of a version that
   exists as staged is refused. From that shared index the registry is expected to refuse a second staging of the same version
   too, so a second run for the same tag fails rather than staging it twice: approve or reject the staged one. This is expected,
   not documented for a staging and not yet observed here (#167, #173); nobody re-runs a release to observe it.
5. **Approve the staged version (Holger, with 2FA).** On npmjs.com, open the package's staged versions, check the version, its
   dist-tag and its provenance (it must name this repository, `publish.yml` and the tag's commit), and approve it; or from a
   terminal signed in as a maintainer, `npm stage list @amalit/registry-client`, then `npm stage approve <stage id>`, which asks
   for the one-time code. A staged version that is wrong is rejected (`npm stage reject <stage id>`) and released again under a new
   version. The dist-tag of a staged version cannot be changed.
6. Check `npm view @amalit/registry-client version` (and that npm shows the provenance attestation), then update the servers' pins.

Do not publish from a laptop, and do not push a tag for a commit that is not on `main`: the guard refuses it.
