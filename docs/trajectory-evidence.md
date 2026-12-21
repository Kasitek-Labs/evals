# Trajectory evidence and ATIF v2 capture

Spectra stores two complementary views of each trial:

- the legacy aggregate execution (`TrialExecution.trajectory`, ATIF v1.8) used by
  existing readers, graders and `evals diff`; and
- native or explicitly converted **ATIF v2.0** evidence (`TrialExecution.atifV2`)
  with append-only source documents, per-document checksums and field-level
  coverage.

The two views are linked by trial, run, task and target identifiers. Historical
ATIF v1.8 bundles are immutable and remain readable; v2 capture never rewrites a
published v1.8 baseline.

## Pinned ATIF v2.0 specification and schemas

The conformance pin lives in
[`packages/contracts/schemas/atif/v2.0`](../packages/contracts/schemas/atif/v2.0):

- Upstream: [`harbor-framework/atif`](https://github.com/harbor-framework/atif)
  at commit `8fae085020bd737a3fc712cfbcae032cb8433c49` (ATIF v2.0, released
  2026-12-18), Apache-2.0. The upstream `LICENSE` is included alongside the
  schemas.
- Files: `atif-record.schema.json`, `common-defs.schema.json`,
  `canonical-actions.schema.json`, plus the official
  `examples/session.atif-e.jsonl` (events) and
  `examples/session.atif.jsonl` (consolidated trajectories) fixtures.

| File | SHA-256 |
| --- | --- |
| `atif-record.schema.json` | `6910641236e13b37c1b2cac9ad17d468c39d395cef778eaf7fb99533238c5262` |
| `common-defs.schema.json` | `d766d67d1b1c6647d29e2a7e8d83c54b6327520573a1b3e5696bdc24e996e8a2` |
| `canonical-actions.schema.json` | `8a4fea5606868d569a97425ea63552ed29d901b37b1ca36759098bb69dedfd68` |
| `examples/session.atif-e.jsonl` | `8226093f414669cdc5a733b7c1d1fcf97b9fd2049eaca4beb88cb2af41b9a36f` |
| `examples/session.atif.jsonl` | `b17a311e16ffde5079c90d76a2c121573f5bb6b059af0ec4d1c93ab42de87467` |

### Decision and runtime dependencies

- Spectra implements ATIF v2 reading and validation in TypeScript in
  `@kasitek/evals-contracts` (`validateAtifV2Ndjson`, `validateAtifV2Record`,
  `parseAtifV2Ndjson`, `nativeAtifV2Metrics`, `projectAtifV2Trajectory`). No
  Python bridge or Harbor runner dependency is required.
- JSON Schema 2020-12 validation uses `ajv` (`^8.20.0`, already present in the
  workspace). The canonical schema files ship as reference artifacts under
  `schemas/` in the published contracts package, and the validator compiles
  matching embedded schema objects (`ATIF_V2_SCHEMA_SOURCES`) so reading
  evidence never needs filesystem access and works in any JS runtime. A core
  test asserts the embedded objects remain byte-equivalent to the pinned JSON
  files.
- Conformance is tested against the official event and consolidated fixtures,
  plus malformed records, conflicting duplicate events, non-contiguous steps,
  session/trajectory ordering, action references, item counts and token
  accounting invariants.
- Validation is strict for new captures and imports: schema violations and
  semantic violations reject the document with line-numbered warnings instead
  of persisting unvalidated evidence. `parseAtifV2Ndjson` remains available for
  lenient inspection. `validateAtifV2Ndjson(text, { lenient: false })` rejects
  non-v2.0 minor versions; the default lenient mode accepts `ATIF-v2.x` minor
  versions while enforcing v2 major semantics.

### Upgrading the pin

1. Update the three schema files, fixtures, `LICENSE` and SHA-256 table above
   from the chosen upstream commit.
2. Regenerate `packages/contracts/src/atif-v2-schemas.ts` from the updated
   schema files and update tests in `packages/core/test/atif-v2-contracts.test.ts`
   and `packages/core/test/atif-v2.test.ts` to prove official fixtures validate
   and malformed inputs fail with line numbers.
3. Record the upstream commit, license, schema hashes and any migration or
   loss notes in `CHANGELOG.md`.
4. Never mutate historical bundles or baselines during a pin upgrade.

## Native Nexus capture

`AgentServerTargetAdapter` reads post-run native ATIF v2 evidence from the
Agents server trajectory endpoint added by `Kasitek-Labs/agents#151`:

- `GET /v1/runs/:id/trajectory?format=atif-v2` — consolidated
  `trajectories` NDJSON document (`.atif.jsonl`).
- `GET /v1/runs/:id/trajectory?format=atif-v2-events` — append-only `events`
  NDJSON document (`.atif-e.jsonl`).

Each document is parsed and validated before acceptance. Missing endpoints,
HTTP failures, a mismatched `document_type`, schema/semantic errors and lenient
warnings are recorded on the run evidence. If only one format is accepted, the
other is reported as unavailable with an explicit loss entry. If neither is
available, `source` is `unavailable` and the legacy ATIF v1.8 trajectory is
derived from run events; it is never mislabeled as v2 native evidence.

`TrialExecution.atifV2` records:

- `schemaVersion: "ATIF-v2.0"`, `source` (`native` / `converted` /
  `unavailable`), `captureMode` (`post_run` for the current Nexus endpoint),
  `producer`, `capturedAt`;
- per-run `runId`, `sessionId`, source `documents` (format, schema version,
  raw NDJSON, record count), warnings and native metric rollup;
- field-level `coverage` using `measured`, `reported`, `estimated`,
  `unavailable`, `redacted` or `partial` states; and
- `warnings` / `losses` for missing formats, rejected documents and fallback
  derivations.

Native metrics come from the consolidated trajectory's spec rollup
(`FinalMetrics`, preferring the single scoped `Session.final_metrics` to avoid
double-counting child or copied prefix steps). Tool calls count unique executed
`tool` actions, excluding copied `original_trajectory_id` steps and
informational `policy`/`internal` actions.

## Bundle artifacts

For each trial with `atifV2` evidence, `RunBundleWriter` persists:

```text
trajectories/<task>-trial-<n>-<run>.atif.jsonl      # consolidated trajectories document
trajectories/<task>-trial-<n>-<run>.atif-e.jsonl    # append-only events document
trajectories/<task>-trial-<n>.atif-v2.json          # versioned Spectra capture manifest
```

The capture manifest (`AtifV2CaptureManifest`, `manifestVersion: "1.0"`) is
separate from standard ATIF records and contains the trial correlation IDs,
source/capture mode, producer, capture time, redaction context from the run
manifest, coverage, warnings/losses, finalization state and per-document
references with relative path, byte count and SHA-256 checksum. It starts as
`pending` when the trial is appended and is marked `finalized` before the bundle
checksums and commit marker are written, so repeated finalization is
idempotent. Bundle `verify()` covers every trajectory and capture manifest
file.

## Counting and coverage semantics

- **Actual model provider attempts** come only from reported evidence:
  native ATIF v2 `total_llm_calls`, explicit `model.started` /
  `model.completed` / `model.failed` events (preferring started attempts when
  present), or explicit legacy `step.completed { step: "model" }` events.
  Streaming chunks, messages and user turns are never counted as calls.
- The deterministic `fixture` adapter reports `modelCalls: 0` (and zero tokens
  and cost by default). `http-json` and hosted HTTP targets trust an explicitly
  reported `metrics.modelCalls` and otherwise leave it `undefined` (unknown).
  `cli-process` and runtime event adapters count only explicit `model` /
  `model_call` events and omit the field when none are reported.
- **Tokens and cost** are reported only when the source provides them. Known
  zero is distinct from unknown. Cache-read, cache-write and reasoning token
  fields are preserved separately when reported.
- **Run summaries** (`TaskSummary` / `RunSummary`) aggregate only known metric
  values and expose `metricCoverage` with observed-trial vs eligible-trial
  denominators for `modelCalls`, `totalTokens` and `costUsd`. A partially
  observed metric is a known subtotal with partial coverage, never extrapolated
  or silently zero. `costPerPassedTask` is emitted only when cost is known for
  every trial.
- **Gates** treat required cost evidence that is unknown as `inconclusive`
  (`missing_cost_evidence`) rather than passing a cost budget by default.

### Capability and counting matrix

| Target / path | Identity & messages | Model attempts | Tool calls | Tokens / cost | Trajectory evidence |
| --- | --- | --- | --- | --- | --- |
| `fixture` / hosted fixture | Scripted reference only | Known zero (`0`) | Scripted reference calls | Known zero defaults, reference may override | ATIF v1.8; explicitly labeled fixture |
| `http-json` / hosted HTTP | Response payload | Reported only or validated ATIF v2 metrics; unknown otherwise (HTTP request never counted as a model call) | Reported response list / validated ATIF v2 actions | Reported only or recomputed from validated ATIF v2 trajectories | Optional validated `atifV2` import (response capture mode) + ATIF v1.8; see [otlp-ingestion.md](otlp-ingestion.md) |
| OTLP export (`/api/otlp/v1/traces`) | Scoped token + span content when captured | Model spans with source precedence/dedup; never inferred from unclassified spans | Tool spans with call IDs/state/errors | Span usage/cache/reasoning/cost; partial when missing | Validated ATIF v2 events + trajectories converted deterministically; see [otlp-ingestion.md](otlp-ingestion.md) |
| `cli-process` / generic runtime protocol | JSONL/structured events | Explicit `model`/`model_call` events only; unknown otherwise | Structured tool events | Reported usage only | ATIF v1.8 derived; no native v2 claim |
| Codex runtime adapter | Native rollout JSONL under isolated `CODEX_HOME` | Actual model call groups / usage records / token boundaries; never log line counts | Native function/custom/web tool calls with outputs | Inclusive OpenAI usage, cache/reasoning, cumulative reconciliation, resumed deltas | Native ATIF v2 events + trajectories built deterministically; see [runtime-adapters.md](runtime-adapters.md) |
| OpenCode runtime adapter | `run --format json` NDJSON (stdout/stderr split) | Finished `step_start`/`step_finish` boundaries; incomplete steps partial | Native tool parts with state/errors | Disjoint buckets normalized to inclusive ATIF totals; runtime cost source | Native ATIF v2 events + trajectories built deterministically; see [runtime-adapters.md](runtime-adapters.md) |
| `model-direct` | Provider response | One actual provider attempt | None | Provider usage; computed cost only with configured pricing | ATIF v1.8 derived |
| `agent-server` (Nexus) | Session messages + run events | Native `total_llm_calls` / model events; legacy explicit step fallback; unknown otherwise | Structured events + native actions | Native rollup / explicit turn usage; unknown otherwise | Native ATIF v2 `.atif.jsonl` + `.atif-e.jsonl` with capture manifest, plus ATIF v1.8 |

## Compatibility with ATIF v1.8 and diffing

- ATIF v1.8 validation, normalization, bundle trajectory files, capture/import,
  and `diffAtifTrajectories` are unchanged for existing artifacts.
- New trials continue to include the ATIF v1.8 projection for existing readers
  and trace diff; v1.8 and v2 evidence are linked by trial metadata.
- Cross-major conversion is explicit. Spectra records losses/warnings instead
  of synthesizing missing steps, and never rewrites historical baselines.
- A common v1.8/v2 diff and gate projection is part of the remaining #143
  scope; current `evals diff` consumes v1.8 artifacts, while v2 artifacts are
  persisted and inspectable via the contract/API described here.

## Privacy and limits

- Capture relies on runtime-side sanitization from the Agents server and run
  manifest redaction context; secret canaries are not reinserted or resolved by
  Spectra. Raw sensitive logs are never fetched by the trajectory reader.
- Documents are size-bounded by the adapter's HTTP timeout and validated in
  memory per run; byte counts and checksums are recorded before bundle
  publication.
- Live acceptance evidence (real Nexus, Codex, OpenCode, Agno/OTLP and hosted
  Spectra UI flows) remains tracked in Kasitek-Labs/evals#143 and is not
  satisfied by these offline contract tests.

## Verification

```bash
pnpm build
pnpm exec vitest run \
  packages/core/test/atif-v2-contracts.test.ts \
  packages/core/test/atif-v2.test.ts \
  packages/targets/test/targets.test.ts \
  packages/core/test/stats.test.ts \
  packages/core/test/release-plans.test.ts
pnpm test
```


## Trajectory comparisons, assertions and gates

`diffTrialExecutions` (in `@kasitek/evals-core`, used by `evals diff`) builds a
common ATIF view for each trial:

- validated ATIF v2 consolidated trajectories are projected to the legacy
  comparison shape (`sourceFormat: "ATIF-v2.0"`, `sourceKind: "native"` /
  `"converted"`), retaining per-step/action `event_ids` references, warnings,
  losses, converter version and `totalWork` metrics from the evidence rollup;
- historical ATIF v1.8 artifacts are read unchanged (`sourceKind: "legacy"`);
- trials without an immutable trajectory derive a view from normalized fields
  and report the derivation as a loss.

Cross-format v1.8/v2 comparisons run on the common evidence subset and emit an
explicit `cross-format comparison` warning; conversion losses and source kinds
are attached to `AtifTraceDiff`. Comparisons align calls by ID where present,
ignore completion order among calls recorded in the same step (independent
parallel tools), and flag argument/observation changes, added/removed calls,
first divergence and metric deltas. Invalid v2 evidence falls back to the
immutable legacy artifact with visible diagnostics instead of mutating or
rewriting evidence.

### Assertions and gate budgets

- `transcript_limits` graders accept `maxModelCalls` (actual provider attempts
  only), `maxToolCalls`, `maxTotalTokens`, `maxLatencyMs`, `maxCostUsd` and
  `maxTurns`. If a configured limit's metric is missing/unknown, the grader
  fails with `missingMetrics` evidence ("transcript limits cannot be verified")
  instead of assuming zero.
- Release gate rules accept `maxModelCalls`, `maxModelCallsIncreasePct`,
  `maxToolCalls`, `maxTotalTokens`, `maxTotalTokensIncreasePct`,
  `maxLatencyP50Ms`, `maxLatencyP50IncreasePct`, `maxCostUsd`,
  `maxCostUsdIncreasePct`, and `minTrialsPerCase`. Unknown required evidence
  yields `inconclusive`; budget exceedances are `blocker` reasons with exact
  actual/threshold values and the verdict is never auto-promoted.
- Existing `approval_behavior` and `effect_receipts` graders cover
  approval-before-write, verified outcome receipts, duplicate/extra committed
  effects, actor/workspace boundaries and handoff narrowing; `tool_calls`
  covers required/forbidden/argument/count assertions. Each grader assertion
  is also projected into a separate `VerifierAssertionResult` carrying verifier
  version/spec digest, expected/actual condition, immutable evidence references
  and an error category that distinguishes assertion failure from permission,
  interruption, unavailable evidence and verifier error; see
  [Verification assertions and reliability](verification-and-reliability.md).
- Repeated-trial reliability is available through plan repetitions/confirmation
  plus `minTrialsPerCase`; `TaskSummary.reliability` reports pass frequency,
  flakiness, failure distribution and latency/cost/token/model-call variance
  over independent logical trials. Retries of the same `trialId` never inflate
  sample counts, gate coverage or `minTrialsPerCase`, and offline regrading
  from immutable trial/recording evidence produces fresh per-assertion
  verifier results without invoking a target.

### Reproducible over-call blocking example

`examples/trajectory-gates.mjs` builds a baseline trial with 3 model calls and a
candidate trial with the same passing answer but 9 model calls. Both answer
graders pass; the candidate's 5-call limit fails with
`maxModelCalls: 9 > 5` (evidence attached), and `evaluateGate` blocks release
with `model_call_budget_exceeded`.

```bash
pnpm --filter @kasitek/evals-core build
node examples/trajectory-gates.mjs
```
