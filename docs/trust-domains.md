# Trust domains: private benchmarks vs customer and public CI

Corpora and artifacts are separated into three trust domains so private
platform benchmarks never leak into customer or public jobs:

| Domain | Identity | Artifact prefix | Baseline scope |
| --- | --- | --- | --- |
| `public` | none | `<root>/public` | `public:public` |
| `customer` | explicit scoped identity (tenant) required | `<root>/customer/<identity>` | `customer:<identity>` |
| `private` | explicit scoped identity (per-job) required | `<root>/private/<identity>` | `private:<identity>` |

Contracts live in `packages/core/src/trust-domains.ts`:

- `resolveCorpusMount({domain, prefixRoot, identity, jobId})` — private and
  customer mounts without an explicit identity fail closed
  (`PRIVATE_IDENTITY_REQUIRED`); identity `"public"`/`"anonymous"` is not a
  scoped identity.
- `ScopedArtifactStore` wraps any `ArtifactStore` and confines
  put/get/list/remove/uri to the mount prefix. Swapping prefixes (a public
  job asking for a private key, or a cache key from another domain) is
  denied (`ARTIFACT_PREFIX_DENIED`), and listings only ever return the
  caller's own prefix.
- Baseline scopes are independent per domain + identity, so a public or
  customer baseline can never be promoted into, or read from, a private
  scope.
- `sanitizeSummaryForExport(summary, mount)` projects a run summary onto
  an aggregate allowlist (status, passAt1, meanScore, hard-gate violations,
  task/trial counts). Task titles, prompts, transcripts, suite IDs and
  digests never survive export; registered canary markers are verified
  absent from the serialized output.

## CI

- **Public CI** (`.github/workflows/ci.yml`) runs `pnpm verify` on the
  synthetic corpora in this repository only (`suites/smoke`,
  `suites/templates`, `suites/kasitek-regression`). It needs no secrets and
  produces a deterministic result without any confidential files. PR jobs
  from forks get the public domain only.
- **Private CI** (see `.github/workflows/private-benchmarks.example.yml`)
  is an opt-in, manually dispatched workflow in the private corpus
  repository. It requires an explicit scoped identity
  (`EVALS_JOB_IDENTITY`), checks the corpus out with a read-only deploy
  credential, runs the same engine, and emits only the sanitized summary
  (`sanitizeSummaryForExport`) as its public artifact — never the corpus,
  prompts, transcripts or canary markers. Logs must be scanned for canary
  markers before upload; the sanitizer throws `EXPORT_MARKER_LEAK` if a
  marker survives projection.

## Verification

`packages/core/test/trust-domains.test.ts` exercises synthetic canary
datasets across all three domains: identity enforcement, prefix-swap
denial, listing isolation, independent baseline scopes, cache-namespace
separation and canary-free sanitized exports.
