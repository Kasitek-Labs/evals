# Agent profiles, controlled comparisons and regression plans

This guide covers the Agents platform-release workflow and single-agent-change workflow. It is
standalone and target-agnostic: Evals owns test definitions, orchestration, evidence and verdicts.
Agents owns execution and deployments through supported adapter APIs; Evals never mutates a live
customer agent to prepare a test.

The same concepts are exposed by the headless API and the CLI:

| Concept | What it is |
|---|---|
| **Profile** | The agent under test: instructions, model binding, tools, knowledge fixtures, policy and credential slots. Published revisions are immutable. |
| **Suite** | The situations and checks: tasks, turns, graders, reference solutions and fixtures. |
| **Plan** | A saved, versioned mapping of profiles to suites, a comparison mode, a target/build and gate rules. |
| **Run** | What actually happened for one isolated job or an ordinary suite run. |
| **Baseline** | An explicitly approved run for one controlled-input scope. |
| **Gate verdict** | `pass`, `fail` or `inconclusive` with coverage, uncertainty and reasons. Never auto-promotes a candidate. |

## Two controlled comparisons

- **Platform release** (`comparisonMode: "platform-release"`): profile revisions, model/settings,
  fixtures, suites, graders and execution policy stay fixed. The platform build changes. Record the
  Agents, runtime, execution and memory versions or digests and identify changed components.
- **Agent change** (`comparisonMode: "agent-change"`): the platform build and test conditions stay
  fixed. Two revisions of the same logical profile are compared, including intentional prompt, model
  or tool changes. Declared changes are shown; accidental changes to controlled inputs are rejected.

Every plan job runs in its own isolated child run with a persisted control manifest (`manifest.control`)
containing workspace, subject ID, axis, plan revision, profile/suite revisions, case IDs and hashes,
grader digest, fixtures, actual target/build, model binding, sampling, repetitions, seed and baseline
pin. Sensitive content is redacted by the existing bundle redaction path.

## Baseline scope

Baselines resolve per workspace, subject, axis, suite and controlled-input fingerprint:

```
ws:<workspaceId>::subject:<subjectId>::axis:<axis>::suite:<suiteId>::fp:<fingerprint>
```

- `platform-release` fingerprint covers profile revision/content, suite hash, grader/fixture digest,
  model binding, sampling, policy and evaluator version. It excludes the platform build, which is the
  intended variable.
- `agent-change` fingerprint covers the platform build, suite, grader/fixture digest, sampling,
  policy and evaluator version. It excludes profile revision/content, model and prompt/tools, which
  are the intended variable.
- The resolver never silently chooses the latest run. With no compatible baseline it returns
  `missing` with suggestions; an incompatible active baseline returns `incompatible` with blockers.
- Promotion, initial approval and rollback require an actor and reason, write an audit event with the
  previous pointer and use optimistic concurrency (`expectedActiveId`). Historical baselines stay
  read-only. Plan executions pin resolved baselines at launch.

Legacy `suite:<suiteId>` and `profile:<profileId>::suite:<suiteId>` baselines remain supported for
existing workspaces and ordinary CLI flows. They are shown as legacy suite baselines and cannot be
used for controlled release decisions.

## Evaluation environments

Plans may optionally reference a versioned evaluation environment (`environment: { id, revision?,
runnerId? }`) for connected, ephemeral or persistent runtimes. The definition, tool policy, host
binding/capability contract, host lifecycle, local container adapter, runtime adapters and CLI/API
flows are documented in [Evaluation environments](evaluation-environments.md). Legacy plans without
an `environment` field keep their existing target semantics and content hashes. Preview resolution is
offline and performs zero provisioning, deployments or model calls; launch captures the resolved
environment snapshot on the execution record (`environment`, never credentials).

### Environment-controlled comparisons

- **Fresh paired arms:** every environment-backed matrix job first runs a fresh baseline arm in its
  own derived scope/lease, then runs the candidate arm in a separate scope/lease. The baseline arm uses
  the pinned baseline build (`comparisons.baseline.build` / `target.baselineBuild`) for
  `platform-release`, or the pinned `baselineProfileRevision` for `agent-change`. Both arms deploy the
  pinned profile revision into scope, resolve host-only credentials/provider configuration, capture
  redacted deployment/evidence receipts and clean up independently.
- **Evidence:** job attempts and records include `baselineRunId` (fresh baseline run) and
  `environmentExecutions` entries per arm with arm, environment revision, scope/namespace, lease id,
  provider, phase, cleanup status, observed identity/build digest, endpoint, deployment receipt and
  redacted evidence. The gate compares the fresh baseline run to the candidate run through existing
  manifests, coverage, flaky and verdict semantics. Failures attach arm records to persisted attempts.
- **No auto-promotion:** fresh baseline arms never move the active approved baseline. Explicit
  promotion/rollback remains the only way to change an approved baseline. Because paired baselines are
  fresh, `evals plan baseline` is rejected for environment plans (exit 2).
- **Connected environments:** read-only connected verification cannot prove immutable build pins or
  per-arm isolation, so preview blocks controlled comparisons with
  `connected_controlled_comparison_unverified` and execution rejects them before any arm starts
  (`CONNECTED_CONTROLLED_COMPARISON_UNSUPPORTED` / `CONNECTED_AGENT_CHANGE_UNSUPPORTED`). Connected
  evidence discloses `controlledComparisonEligible: false` and zero deployments/resets/mutations.
- **Fail closed:** provisioning, readiness, deployment, invocation, evidence or cleanup failure fails
  the job; cleanup failure quarantines the lease and blocks reuse until verified retry. Infrastructure
  failure never yields a passing release.
- **CLI/CI:** `evals environment preflight <id> --plan <planId> --json` performs offline readiness
  checks; `evals plan preview <planId> --json` shows runner, baseline/candidate builds, lifecycle,
  expected trials, resource limits, estimates and blockers; `evals plan run <planId> --json` returns
  exit `0` pass, `1` behavioral failure, `3` inconclusive/blocked. Use `evals environment leases`,
  `inventory`, `reconcile` and `quarantine ...` for cleanup diagnostics. `pnpm rehearse:environments`
  exercises the complete deterministic CLI workflow with a test-double container CLI; see
  [`evidence/issue-137/deterministic-environment-rehearsal.json`](../evidence/issue-137/deterministic-environment-rehearsal.json).
  `pnpm rehearse:environments:containers` is the opt-in real container lifecycle rehearsal (requires
  approved runtime/Postgres digests and a real engine).

## Quickstart: blank workspace to first verified fix

The repository ships synthetic reference profiles (`profiles/ref-*.json`), fixture policies
(`profiles/fixtures/ref-*/`) and matching suites (`suites/references/ref-*.yaml`). They need no
credentials and run on the deterministic fixture target.

```bash
pnpm build
export EVALS_RESULTS_DIR="$PWD/results"

# 1. Inspect the reference profiles and suites (offline).
pnpm exec evals profile lifecycle --json
pnpm exec evals plan presets --json

# 2. Create a saved plan from the quick-smoke preset.
pnpm exec evals plan create --preset quick-smoke --id plan-quick-smoke
pnpm exec evals plan validate plan-quick-smoke

# 3. Run known-good build A baseline candidates (one run per profile/suite scope).
pnpm exec evals plan baseline plan-quick-smoke --target targets/fixture.yaml \
  --build-id agents-A --build-version 0.1.0 --build-runtime-version 1.0.0 \
  --json > /tmp/plan-a.json

# 4. Approve the initial baseline for each scope from the run IDs printed above.
#    (Use --json output to read .data.runs[].runId; or use the printed approve commands.)
pnpm exec evals baseline approve <runId> --actor local-owner \
  --reason "initial known-good build A"

# 5. Run build A against the approved baseline; it should pass.
pnpm exec evals plan run plan-quick-smoke --target targets/fixture.yaml \
  --build-id agents-A --build-version 0.1.0 --build-runtime-version 1.0.0 --json
```

To create a new profile from scratch, use the `/api/agent-profiles` API or the CLI:

```bash
evals profile create ./my-profile.json --suite my-suite --tag smoke --actor local-owner
evals profile draft my-profile ./my-profile.json --base-revision 1
evals profile diff my-profile --from 1 --to draft
evals profile publish my-profile --note "v2 prompt"
```

Publishing creates a new immutable revision. Editing a published profile writes a draft; restoring an
older revision writes a new revision; duplication creates a new identity with no inherited results or
baseline; archive preserves history and lists affected plans.

## Rehearsing a faulty build and a verified fix

A plan with `platform-release` keeps the profiles fixed and changes only the build. The
deterministic rehearsal (`pnpm rehearse:plans`) starts a local HTTP test double with three build
endpoints:

- **build A** replays reference solutions correctly. Approve it as the initial baseline.
- **build B** returns the same “Booked” final answer for Dispatch but emits two committed
  `dispatch_assign` effect receipts. The Dispatch case fails on `effect_receipts.exactly_one_committed`
  and `tool_calls.count_bounds`; Memory remains green. The gate returns `fail` and blocks release.
  Build A remains the active baseline.
- **build C** emits one committed receipt and passes. Resolve the triage record with a note/linked fix
  run, explicitly promote C with a reason, then demonstrate rollback to A.

```bash
pnpm rehearse:plans
```

The script uses temporary databases/results and does not mutate tracked workspace files. It also
covers agent-change regression (profile v2 failing while the platform baseline is unaffected),
mixed build/profile rejection, missing baseline, incomplete coverage, cancellation/resume and flaky
confirmation.

## Regression plans

Plans are saved records with revisions and content hashes. Supported presets (`evals plan presets`):

| Preset | Mode | Purpose |
|---|---|---|
| `quick-smoke` | platform-release | Dispatch and Memory smoke on every pull request. |
| `full-release` | platform-release | All ten synthetic reference profiles before a platform release. |
| `memory-runtime-tools` | platform-release | Memory, workflow recovery, tools and restricted-tool denial. |
| `model-change` | agent-change | One logical agent across profile revisions with platform fixed. |
| `nightly` | platform-release | Full regression with schedule example `0 2 * * *`. |

Exported example plans live in `examples/plans/` and can be imported with `evals plan import`.
Plans can be validated/previewed before launch; the preview expands the matrix
(profile × suite × case × repetition), estimates executions/cost, reports missing setup and flags
stale profile revisions or changed suite hashes. Plan executions pin the plan revision, profile
revisions, suite hashes and resolved baselines.

### Matrix execution

- Every matrix job has a stable ID `profile@revision:suite:case:rN` and runs as an isolated child run.
- Attempts are persisted with run IDs, bundles, summaries and errors. Completed jobs are not
  re-executed on resume.
- Concurrency, timeouts, repetitions and spend limits are enforced. Infrastructure errors retry
  separately from behavioral failures and failed attempts are preserved.
- Cancellation marks queued jobs skipped and running jobs cancelled; the gate is evaluated as
  `inconclusive`. `plan resume` continues unfinished jobs. `plan rerun --job <id>` creates a child
  execution linked to the parent and merges parent evidence when evaluating the gate.
- `idempotencyKey` reuses the matching execution instead of launching a duplicate.

### Gate rules and verdicts

Default gate rules (`gateRules.version: "1.0"`):

```json
{
  "mandatoryCases": [],
  "mandatoryTags": [],
  "criticalTags": ["critical"],
  "minGradableCoverage": 1,
  "maxPassRateDropPp": 0,
  "maxScoreDrop": 0.05,
  "maxLatencyP50IncreasePct": 100,
  "maxCostUsdIncreasePct": 100,
  "requireControlled": true,
  "requireConfirmationForFlaky": true,
  "confirmationTrials": 3
}
```

Optional budget/reliability gate rules (non-negative; absent means unset):
`maxModelCalls`, `maxModelCallsIncreasePct`, `maxToolCalls`, `maxTotalTokens`,
`maxTotalTokensIncreasePct`, `maxLatencyP50Ms`, `maxLatencyP50IncreasePct`,
`maxCostUsd`, `maxCostUsdIncreasePct`, and `minTrialsPerCase`. Unknown
model/token/cost evidence for a configured budget returns `inconclusive`
(`missing_*_evidence`) rather than passing; a sample count below
`minTrialsPerCase` returns `inconclusive` (`insufficient_trial_samples`).
Retries of the same logical `trialId` are collapsed before coverage, flaky and
sample-count checks, so a retry can never satisfy `minTrialsPerCase` or replace
a graded failure. Suite graders also support `transcript_limits` fields
`maxModelCalls`, `maxTotalTokens`, `maxCostUsd`, and `maxToolCalls`; the grader
fails when the limited metric is unavailable instead of treating unknown as
zero, and the per-assertion verifier result records that condition as
`inconclusive` / `unavailable_evidence`. Reliability statistics are documented
in [Verification assertions and reliability](verification-and-reliability.md).

- **Fail** blocks release: behavioral regressions beyond thresholds, critical/mandatory failures,
  security/hard-gate violations, failed grader/contamination, spend limit exceeded, and
  model/tool/token call budget exceedances.
- **Inconclusive** blocks release: missing/incompatible baseline, missing setup, target outage,
  incomplete gradable coverage, cancelled/partial execution, unconfirmed flaky cases.
- **Pass** requires sufficient gradable coverage and no blockers. A plan with an approved or
  known-good baseline source is `inconclusive` when no compatible baseline exists; use
  `evals plan baseline` to produce candidate runs for initial approval. Exploratory plans with
  `baselineSource.mode: "none"` can pass on coverage/behavior but do not create a baseline.
- Flaky/borderline cases show sample counts and uncertainty; confirmation reruns are stored separately
  and never replace the original result.
- The verdict never promotes the candidate. Promotion is explicit through the baseline API/CLI.

## CLI reference

`evals` exits with distinct codes:

| Code | Meaning |
|---|---|
| `0` | Pass / success |
| `1` | Behavioral failure / failing gate / validation failure |
| `2` | CLI usage or input error |
| `3` | Inconclusive gate |
| `4` | Baseline conflict (concurrent promotion/rollback) |

JSON output follows `{ "ok": true, "data": ... }` or
`{ "ok": false, "error": { "code", "message", "details" } }` where applicable.

Key commands (see `evals help` for the full list):

```bash
evals profile lifecycle|create|draft|publish|discard|diff|restore|archive|unarchive|duplicate|attach-suite|detach-suite|preflight-revision
evals plan list|show|presets|create|save|validate|preview|run|executions|status|cancel|resume|rerun|export|import|duplicate|archive
evals baseline resolve <runIdOrBundle> --json
evals baseline approve <runId> --actor WHO --reason TEXT [--label LABEL]
evals baseline promote <runId> --actor WHO --reason TEXT [--expected-active ID]
evals baseline rollback --scope-key KEY --actor WHO --reason TEXT [--to-baseline ID|--to-run ID]
evals baseline history --scope-key KEY --json
evals gate list [--execution ID] [--verdict pass|fail|inconclusive]
evals gate show <verdictId>
evals triage list [--status open|confirmed|waived|resolved]
evals triage update <regressionId> --action confirm|resolve|waive|reopen|note|link_fix --note TEXT
```

Build overrides on `plan run|resume|rerun`:

```bash
--build-id ID
--build-component KEY=VALUE
--build-commit SHA
--build-version AGENTS_VERSION
--build-runtime-version RUNTIME_VERSION
--build-image-digest DIGEST
```

`--build-component` may be repeated (for example `--build-component memory=0.2.0 --build-component
runtime=0.3.1`). Changed components are recorded in the control manifest and provenance diff.

## API

Workspace-scoped endpoints (existing routes keep their shapes; release routes are additive):

- Profiles: `GET /api/agent-profiles?enriched=1`, `POST /api/agent-profiles/create`,
  `GET /api/agent-profiles/:id/detail`, `PUT|DELETE /api/agent-profiles/:id/draft`,
  `POST /api/agent-profiles/:id/publish|restore|archive|unarchive|duplicate|preflight-revision`,
  `GET /api/agent-profiles/:id/diff`, `POST /api/agent-profiles/:id/suites`,
  `DELETE /api/agent-profiles/:id/suites/:suiteId`, `PUT /api/agent-profiles/:id/organization`,
  `GET /api/agent-profiles/:id/affected-plans`, `POST /api/agent-profiles/import` (with `onConflict`),
  `GET /api/agent-profiles/:id/export`.
- Plans: `GET|POST /api/regression-plans`, `GET /api/regression-plans/presets`,
  `POST /api/regression-plans/validate|preview|import`, `GET /api/regression-plans/:id`,
  `GET /api/regression-plans/:id/preview|export`, `POST /api/regression-plans/:id/duplicate|archive`.
- Executions: `GET|POST /api/plan-executions`, `GET /api/plan-executions/:id`,
  `POST /api/plan-executions/:id/cancel|resume|rerun`.
- Gates: `GET /api/gate-verdicts`, `GET /api/gate-verdicts/:id`.
- Baselines: `GET /api/baselines/resolve`, `POST /api/baselines/approve|promote|rollback`,
  `GET /api/baselines/history|show`, `GET /api/baselines?scopeKey=...|all=1`.
- Triage: `GET /api/regression-triage`, `GET|PATCH|POST /api/regression-triage/:id`.
- Compare: `GET /api/compare/report?...&enriched=1` adds `enriched` fields (`controlled`,
  `baselineControl`, `candidateControl`, `baselineResolution`, `gate`) without breaking the legacy
  report shape.

All mutating requests require an actor (defaults to `EVALS_ACTOR`/`local-owner`). Set
`EVALS_API_TOKEN` to require bearer authentication on `/api/*`. A non-local `EVALS_WORKSPACE_ID`
partitions plans and baselines.

## CI examples: PR smoke, nightly full run, pre-release, environments

The same saved plans drive all three plan examples. See `examples/ci/`:

- `pr-smoke.yml`: runs `plan-quick-smoke` against the candidate build and fails the check when the
  gate is `fail`/`inconclusive` (exit codes 1/3). Approve baselines out of band or pin an approved
  baseline scope; first runs report missing baseline as inconclusive when a comparison is required.
- `nightly.yml`: scheduled nightly full run with `schedule: "0 2 * * *"` example, publishes a
  concise summary and restricted artifact paths.
- `pre-release.yml`: pre-release full plan plus evidence bundle upload; a failing gate prevents
  release.
- `environments.yml`: runs `pnpm rehearse:environments` on pull requests and uploads the
  machine-readable rehearsal report; an opt-in `workflow_dispatch` job runs the real container
  rehearsal from approved repository variables. Host capabilities/bindings files are host-local runner
  configuration and must never contain credentials; environment-backed plan runs follow the same
  `--json` + stable exit-code + restricted artifact pattern.

### Scheduling, retention, cleanup and recovery

- **Scheduling:** use the plan's `schedule` field (cron example `0 2 * * *`) to drive an external
  scheduler or CI cron. Evals does not run a background daemon; the schedule is declarative metadata
  returned by the API and exported plans.
- **Retention:** bundles live under `EVALS_RESULTS_DIR/runs/<runId>` and plans/verdicts/baselines in
  the store (`.runtime/evals.db` locally or Postgres/S3 hosted). Use `evals prune --days N
  --dry-run` before deleting expired bundles; database records are append-only by `runId` and
  baselines keep their history. Keep the active baseline bundle and linked fix evidence longer.
- **Cleanup:** cancel an execution to stop queued jobs, then resume only when needed; reruns create
  child executions instead of mutating the parent. Triage records preserve audit history.
- **Recovery:** if a run process is interrupted, `evals plan status <executionId>` shows persisted
  attempts. `evals plan resume <executionId>` continues unfinished jobs without double-counting
  completed jobs. If a baseline promotion conflicts (`409`/exit 4), refresh the scope history and
  retry with the current `expectedActiveId`. If a target is unavailable, fix the target and resume;
  the gate stays inconclusive until coverage is complete.

## API workflow

The headless API (and clients such as the hosted Spectra frontend) exposes:

1. **Agent profiles**: search/filter, create from template or blank, edit guided JSON, save draft,
   publish revision, inspect diff/history, restore, duplicate, archive/unarchive, attach/detach
   suites, run deploy preflight, import/export portable bundles.
2. **Regression plans**: create from preset, preview matrix/cost/setup blockers, validate, run,
   inspect execution jobs and gate reasons, cancel/resume/rerun, export/import/duplicate/archive.
3. **Compare**: controlled comparison matrix grouped by scope key, baseline resolution/gate preview,
   promote/rollback with actor/reason; uncontrolled legacy suite baselines are clearly marked.
4. **Triage**: open → confirmed → resolved/waived with owner, notes, linked fix run and reopen.

Responses include empty, blocker, stale reference, partial failure and missing-baseline states from
persisted data, and raw control manifests stay behind detail endpoints.

## Reference profiles and negative controls

The ten synthetic reference profiles and suites cover general assistant instruction adherence,
memory recall and isolation, research citations, knowledge grounding, tool argument accuracy, support
escalation, dispatch booking exactly once, workflow recovery, long-context retention and
restricted-tool denial. Each suite has at least one passing fixture and a negative-control assertion
(such as `must_not_call`, `not_contains`, abstention, effect receipts or count bounds) that fails a
deliberate plausible-but-wrong execution. `pnpm validate:references` validates every reference suite
against its fixture and verifies each suite rejects its negative control.

## Regression alignment

- **Grading:** deterministic graders, hard gates, effect receipts and explicit assertions
  decide behavior; a plausible final answer cannot excuse duplicate actions or permission violations.
- **Standalone API and CLI:** the headless server API and CLI complete the standalone regression workflow
  without an Agents account, while reference profiles are easy to find for Agents users from
  `profiles/ref-*.json` and `suites/references/ref-*.yaml`; switching workspaces cannot reuse another
  workspace's baseline.
- **Private vs public CI:** public examples use only synthetic profiles/fixtures and
  deterministic fixture/HTTP test doubles. Private platform benchmarks stay outside this repository;
  workspace scoping and artifact allowlists keep private suites, credentials and evidence out of
  public CI. Cross-repo work needed from Agents (for example additional build metadata or isolated
  test-scope APIs) is tracked in issue #131 rather than by mutating live customer agents.

## Rehearsal evidence (issue #131)

- **Deterministic rehearsal:** `pnpm rehearse:plans` runs the A/B/C/D fixture and HTTP test-double
  workflow (passing baseline, faulty build with two committed dispatch receipts, triage, fix,
  promote/rollback, agent-change v2, mixed/unrelated rejection, missing baseline, suite drift,
  grader failure, outage, cancel/resume and flaky confirmation). The latest machine-readable report
  is checked in at [`evidence/issue-131/deterministic-rehearsal.json`](../evidence/issue-131/deterministic-rehearsal.json).
- **Real isolated Agents rehearsal:** [`evidence/issue-131/real-agents-rehearsal.json`](../evidence/issue-131/real-agents-rehearsal.json)
  records the two-isolated-PostgreSQL-database, two-Agents-server rehearsal against commit
  `9752b8a5d9c8e81bc18b60f52520d7b5e6040435` and a faulty build whose isolated runtime drops agent
  instructions. It includes build IDs, commands, controlled scope keys, gate reasons, model-call
  evidence and sanitized console screenshots under [`evidence/issue-131/screenshots/`](../evidence/issue-131/screenshots/).

## Rehearsal evidence (issue #137)

- **Deterministic environment rehearsal:** `pnpm rehearse:environments --report
  evidence/issue-137/deterministic-environment-rehearsal.json` runs the CLI end-to-end against a
  temporary SQLite store and a test-double container CLI with loopback Nexus-compatible runtimes. It
  records zero container commands during preview, isolated baseline/candidate arm scopes and leases,
  faulty build B failing `assign-technician` at the gate, fixed build C passing, no automatic baseline
  promotion, and cleanup-failure quarantine followed by verified retry cleanup to zero leaks.
- **Opt-in real container rehearsal:** `pnpm rehearse:environments:containers` requires
  `EVALS_REAL_CONTAINER_REHEARSAL=1`, approved runtime/Postgres digests and a real Podman/Docker
  engine. It verifies real host-lifecycle provisioning, loopback readiness/build identity, scoped
  credential resolution/redaction, evidence capture, cleanup verification and zero-leak inventory. It
  has not been run against an approved runtime image in this environment and remains an unchecked
  definition-of-done item along with live external integration, credential-lifecycle and hosted parity
  walkthroughs (see [Limits and unverified items](evaluation-environments.md#limits-and-unverified-items)).

