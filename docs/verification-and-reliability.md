# Verification assertions and repeated-trial reliability

This page documents the independent per-assertion verifier contract and the
repeated-trial reliability summary introduced for issue #143 (phase 5). Both
are additive: existing ATIF v1.8 evidence, bundles, stores and CLI exit codes
continue to work, and older bundles without `verifications` or `reliability`
are read as having unavailable derived fields rather than synthesized values.

## Verifier assertion results

Every graded trial records `verifications: VerifierAssertionResult[]` and a
compact `verificationSummary`. Each entry represents one grader assertion, not
one agent output, and carries:

| Field | Meaning |
| --- | --- |
| `assertionId` / `assertionIndex` | Stable assertion identity derived from the immutable source and grader spec digest. |
| `label` | Human-readable assertion label. |
| `verifier` | `{ id, version, type, graderIndex, specDigest }`. `version` is the evaluator version (`0.2.0`); `specDigest` freezes the grader definition used. |
| `status` | `passed`, `failed`, `inconclusive`, `skipped`, or `error`. |
| `errorCategory` | For non-passing checks: `assertion_failed`, `permission_denied`, `interrupted`, `unavailable_evidence`, `verifier_error`, or `not_applicable`. |
| `expected` / `actual` | Expected condition derived from the grader and the observed condition/message from immutable execution evidence. |
| `score`, `weight`, `hardGate`, `required`, `dimension` | Scoring metadata matching the underlying grader result. |
| `evidenceRefs` | Stable references (`trial` or `recording`, transcript/final output, `tool_call:<id>:<name>`, `approval`, `outcome`, `effect`, `metrics`, `trajectory`) with optional sha256 digests. |
| `recordedAt`, `evidenceDigest` | When the verifier result was produced and a digest binding the source execution, grader spec and observed condition. |
| `source` | Trial or recording provenance (`kind`, `id`, `taskId`, `trialId`, `runId`). |

Status classification keeps evidence availability separate from behavioural
failure:

- a failed assertion with observed contrary evidence is `failed` /
  `assertion_failed`;
- a permission/auth failure while evaluating is `error` /
  `permission_denied`;
- interruption, cancellation or timeout is `inconclusive` / `interrupted`;
- missing telemetry, a target without a capability, or an unavailable metric
  required by `transcript_limits` is `inconclusive` /
  `unavailable_evidence` (the underlying grader result remains failed for
  existing scoring compatibility, but the verifier assertion says the condition
  could not be proved);
- an internal grader crash is `error` / `verifier_error`.

Verifier messages and outputs are redacted before persistence. Correlation IDs
(`sessionId`, `run_id`, `trialId`) remain intact for traceability.

## Offline regrading from immutable evidence

Regrading is a pure function of recorded evidence, task definition and target
capabilities. It never invokes a target adapter or replays external writes:

- `regradeRecording({ recording, task, capabilities, now })` in
  `@kasitek/evals-core` regrades a sanitized `TrialRecording` and returns new
  `RegradeEvidence` with fresh `grades` and `verifications`. The source
  recording and its digest are unchanged. `evals replay regrade <recording>
  --suite <suite> [--out evidence.json] [--json]` exposes this through the CLI
  and writes the new evidence separately; withdrawn, fixture-drifted or
  turn-mismatched recordings fail closed.
- `regradeTrialEvidence({ trial, task, capabilities, now })` regrades a
  persisted `TrialResult` (bundle/store/API evidence) into
  `TrialRegradeEvidence` with `sourceTrialId`, `sourceRunId`,
  `sourceExecutionDigest`, permissions-aware grades, per-assertion
  `verifications`, status, score and deterministic digest. The source trial is
  cloned and never mutated.

Both APIs derive the same stable `evidenceId` for identical sanitized input and
timestamp, so CI can compare regraded evidence reproducibly.

## Repeated-trial reliability

`RunSummary.tasks[].reliability` (and `RunSummary.totalTrials`, coverage,
pass rates and variance denominators) is computed over **independent logical
trials**, identified by `trialId`:

- Retries of the same logical trial are collapsed before aggregation. The
  first gradable result stands, so a later retry that passes never erases a
  graded failure; a transient pre-dispatch error may be filled by a gradable
  retry but still counts as one trial. Trials without a `trialId` are treated
  as distinct entries.
- `minTrialsPerCase` release gates use the same collapsed trial list, so
  retries cannot satisfy a reliability sample requirement or inflate flaky
  probabilities. Gate coverage (`expected`, `attempted`, `gradable`, `missing`)
  is also computed from independent trials.
- `reliability` includes `independentTrials`, `passed`, `failed`, `passRate`,
  `flaky` (mixed pass/fail among independent trials),
  `failureDistribution` by failure category, and population `mean`,
  `variance`, `stdDev`, `min`, `max`, `p50`, `p95` for latency and, where
  observed, cost, tokens and model calls. Unknown cost/token/call values are
  omitted rather than treated as zero.
- `reduceResults` continues to separate gradable, skipped, errored and missing
  trials for eligibility; zero gradable observations never pass.

`evals inspect` prints flakiness and latency/cost standard deviations for each
task in human output, while `--json` exposes the full structured summary and
per-trial `verifications`. Evidence bundles and SQLite/PostgreSQL stores persist
the new fields as additive JSON.

## Tests

```bash
pnpm exec vitest run \
  packages/core/test/verification.test.ts \
  packages/core/test/stats.test.ts \
  packages/core/test/engine.test.ts \
  packages/core/test/release-plans.test.ts \
  packages/core/test/replay.test.ts \
  packages/cli/test/replay.test.ts \
  packages/cli/test/compat-corpus.test.ts
```
