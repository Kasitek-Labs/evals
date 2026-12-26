# Release and consumer updates

Evals publishes the public workspace packages in dependency order from `scripts/release-packages.json`:
`@kasitek/evals-contracts`, `@kasitek/evals-core`, `@kasitek/evals-environments`,
`@kasitek/evals-targets`, `@kasitek/evals-host`, `@kasitek/evals-server`, and `@kasitek/evals-cli`.
`@kasitek/evals-host` is a first-class release package. Do not add packages to the workflow independently:
change the inventory file and let validation prove the list matches every public workspace manifest.

## Validation

`node scripts/release.mjs validate --tag vX.Y.Z` checks:

- `scripts/release-packages.json` lists every non-private workspace package exactly once, with no private or missing entries;
- every public package has the same version, matching the release tag `vX.Y.Z`;
- internal dependencies use `workspace:*`, resolve to a listed public package, and appear after their dependencies;
- `CHANGELOG.md` has exactly one dated `## [X.Y.Z] - YYYY-MM-DD` entry with release notes.

Normal pull requests run only the lightweight `check:release` validation and release-tooling unit tests (`test:release`) through `pnpm verify`. They do not pack or install release artifacts. Release packaging and installation checks run only in the release workflow.

## Packaging and publication dry run

The release workflow runs on a pushed `v*` tag or by manual `workflow_dispatch` with an explicit existing
`release_tag`; it checks out that tag, verifies the checked-out commit is the tag commit, validates the tag and
changelog, and requires a successful existing CI run for that exact commit. CI evidence is reused; if no CI run
exists it dispatches CI once and asks you to rerun the release workflow after it completes.

To rehearse packaging without registry or GitHub writes:

```sh
pnpm build
node scripts/release.mjs pack --tag v0.2.0 --out /tmp/evals-release-artifacts
node scripts/release.mjs verify-packed --tag v0.2.0 --dir /tmp/evals-release-artifacts
node scripts/check-release-artifacts.mjs --dir /tmp/evals-release-artifacts
node scripts/release.mjs publish --tag v0.2.0 --dir /tmp/evals-release-artifacts --dry-run
```

`pack` validates the release, packs each package once, verifies that packed dependency declarations no longer contain
`workspace:` references and point at the aligned version, and writes `SHA256SUMS.txt`. `verify-packed` rechecks those
declarations and checksums. `check-release-artifacts` extracts the tarballs into a clean consumer directory and runs a
packed `@kasitek/evals-host` import/compile check plus a packed CLI `validate` and fixture `run`. Existing
`check:engine-consumer` still verifies the packed core engine and host API compatibility. Neither check writes to the
registry.

The release workflow builds and packs once, uploads the tarballs and checksum file as a workflow artifact, and both
`publish-npm` and `github-release` download and reuse that exact artifact. The tarballs and `SHA256SUMS.txt` attached to
the GitHub Release are the same files published to npm.

## Publishing retries and failure handling

- Keep release tags immutable; do not move or delete a tag to recover a release.
- Rerun failed workflow jobs after a transient failure. `publish` verifies the packed artifact identity, computes each
  tarball's SHA512 integrity, and checks npm metadata (`name`, `version`, `dist.integrity`) before publishing. A
  confirmed already-published version is skipped only when package metadata and `dist.integrity` exactly match the
  verified tarball; an npm `404`/missing-version response means it is unpublished and that exact tarball is published;
  integrity mismatch, missing integrity, malformed metadata, or any registry/auth/network error fails the job instead of
  being treated as missing or matching.
- If a package already exists, do not overwrite its version. Fix forward with a new version and changelog entry.
- If exact-commit CI is still running, wait and rerun the release workflow. If CI failed, retry the failed CI jobs or
  fix the failure; the release workflow does not blindly repeat the full CI suite. If no CI run exists, the workflow
  dispatches CI once for the tagged commit and stops so its evidence can be reused on the next run.
- Publication failures are surfaced by the existing GitHub Actions job status; there is no separate publication
  recovery coordinator.

## Spectra consumer update

Spectra consumes the published registry packages and vendored tarballs pinned in Kastek's root `package.json`
`pnpm.overrides` (`@kasitek/evals-contracts`, `@kasitek/evals-core`, `@kasitek/evals-host`, `@kasitek/evals-targets`)
under `products/spectra/vendor/`. After a new Evals release is explicitly approved and published:

1. Download the matching GitHub Release tarballs and verify them against its `SHA256SUMS.txt`.
2. Replace the matching `products/spectra/vendor/kasitek-evals-<package>-<version>.tgz` files in a Kastek change.
3. Update the `pnpm.overrides` file references in Kastek's root `package.json` and refresh `pnpm-lock.yaml`.
4. Open the consumer update change with the Evals release/tag link and run the hosted Spectra integration checks in
   that change before merging. Do not automate downstream dependency pull requests or force consumer adoption from the
   Evals workflow.

GitHub Release notes use the matching curated changelog entry saved as `RELEASE_NOTES.md` during packaging.
