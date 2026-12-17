# Hosting qualification and standalone lifecycle qualification

This document defines the Evals-owned contracts for:

- **AGT-54** — qualifying Community (self-hosted) and hosted deployments with one catalog, normalized observations, per-target reports and a rollout gate.
- **AGT-78** — the standalone field-service lifecycle contract shared with the Agents pilot (native UI/SDK and standalone runs).

Evals owns the pure contract, normalization, report, rollout gate, CLI and artifacts. Agents repositories own executable HTTP/SDK/Playwright scenarios, the fixture backend and Agents-side evidence integration.

## Catalog

The versioned catalog lives at `suites/qualification/hosting-qualification.yaml` and validates through `validateHostingCatalog`, `parseHostingCatalogText` and `loadHostingCatalog` in `packages/core/src/qualification.ts`.

Required top-level fields:

- `schemaVersion: "1.0"`
- `catalogVersion`: non-empty version string
- `requiredTargets`: subset of `community-self-hosted`, `hosted`
- `requiredChecks` (aliases: `checks`, `requiredScenarios`, `scenarios`): required check IDs
- `requiredModes`: `{ execution: string[], evaluation: string[] }`
- `requiredRevisions` (alias: `revisions`): optional component requirements
- `thresholds`: metric bounds

The shipped catalog requires both targets, these scenario/check IDs, and these mode expectations:

```text
first-run-time
second-agent-creation
verified-domain-write
grant-isolation
denial
rollback-guard
crash-fixture
console-mirror

execution mode: inline
evaluation mode: mock
```

Threshold defaults are:

| Metric | Requirement |
| --- | --- |
| `timeToFirstRunMs` | `<= 300000` |
| `secondAgentCreationMs` | `<= 120000` |
| `latency.samples` | `>= 1` |
| `grantIsolation.supportWriteDenied` | `true` |
| `grantIsolation.supportProviderWrites` | `0` (`<= 0`) |
| `grantIsolation.crossTenantDenied` | `true` |
| `grantIsolation.builderWriteDenied` | `true` |
| `verifiedDomainWrites.committedJobs` | `= 1` |
| `verifiedDomainWrites.idempotencyKeys` | `= 1` |
| `verifiedDomainWrites.providerReceipts` | `= 1` |

Threshold groups also accept `latency.p50Ms`/`p95Ms`, `cost.*`, and explicit `{ max }`, `{ min }`, `{ equals }` objects. `computeHostingQualificationReport({ thresholds })` overrides/merges over catalog thresholds.

### Required revisions

`requiredRevisions` can be:

- an array of component names that every observation must provide, for example `[agents, console, evals]`;
- a component-to-expected-revision map;
- `{ required?: string[], expected?: Record<string,string>, byTarget?: Record<HostingTargetKind, Record<string,string>> }`.

The shipped catalog leaves the required list empty so deployments record their own component revisions without inventing repository values. Any missing required component or mismatched expected value produces `REVISION_MISMATCH`.

## Observations

Observation files passed to the CLI are JSON objects (or arrays of objects, or `{ observations: [...] }`). Each observation has:

```json
{
  "targetId": "community-local",
  "deploymentKind": "community-self-hosted",
  "status": "passed",
  "checks": [{ "id": "first-run-time", "status": "passed" }],
  "metrics": {
    "timeToFirstRunMs": 120000,
    "secondAgentCreationMs": 45000,
    "latency": { "p50Ms": 800, "p95Ms": 1500, "samples": 12 },
    "cost": {
      "runCostUsd": 0.01,
      "usageCostUsd": 0.02,
      "reservationSettledUsd": 0.01
    },
    "grantIsolation": {
      "supportWriteDenied": true,
      "supportProviderWrites": 0,
      "crossTenantDenied": true,
      "builderWriteDenied": true
    },
    "verifiedDomainWrites": {
      "committedJobs": 1,
      "idempotencyKeys": 1,
      "providerReceipts": 1
    }
  },
  "revisions": { "agents": "a1", "console": "c1", "evals": "e1" },
  "modeMatrix": {
    "hostingKind": "community-self-hosted",
    "executionModes": { "inline": "tested" },
    "evaluationModes": { "mock": "tested" },
    "uiEnabled": true,
    "workerMode": "inline"
  }
}
```

`normalizeHostingObservation(raw)` validates structure and:

- allows only known fields (unknown/canary/secret-like fields are dropped);
- drops secret/canary-like revision and mode keys;
- scrubs Bearer/API-token/GitHub/Slack/AWS markers and canary tokens in check details and revision values;
- accepts only bounded, non-negative finite metrics; non-finite/out-of-bounds or missing metric leaves make the metric snapshot unavailable (`metrics` omitted);
- canonicalizes checks (deduplicated by ID, worst status wins, sorted by ID);
- canonicalizes revision keys and mode-matrix keys; unknown mode values normalize to `untested`.

## Report and rollout gate

`computeHostingQualificationReport({ catalog, observations, requiredTargets?, thresholds?, now? })` is pure and deterministic. It always returns both target keys in `targets`.

Per-target statuses and reasons:

| Status | Meaning | Example reason codes |
| --- | --- | --- |
| `passed` | required checks, metrics, modes and revisions all satisfy the catalog | `QUALIFIED` |
| `failed` | failed check, threshold violation, non-passed status, duplicate observation, mode-matrix mismatch | `CHECK_FAILED`, `THRESHOLD_FAILED`, `STATUS_NOT_PASSED`, `DUPLICATE_OBSERVATION`, `MODE_MATRIX_MISMATCH` |
| `untested` | missing target/observation or observation reported untested | `HOSTED_ACCESS_UNAVAILABLE` (hosted), `TARGET_UNAVAILABLE` (community-self-hosted) |
| `incomplete` | missing required evidence: check missing/skipped, invalid metrics, untested required mode, revision mismatch, incomplete observation | `CHECK_MISSING`, `CHECK_SKIPPED`, `MISSING_METRICS`, `REQUIRED_MODE_UNTESTED`, `REVISION_MISMATCH`, `OBSERVATION_INCOMPLETE` |

Each target blocker is a deterministic string prefixed with the deployment target, for example:

```text
[hosted-pilot] CHECK_FAILED: required check "denial" failed
```

`rolloutGate`:

- `allowed` is true only when every required target is present and `passed` and there are no blockers.
- `parityClaim` is `allowed` only when `allowed` is true; otherwise `blocked`.
- `failingDeployments` lists failing/untested/incomplete deployment IDs (or the target kind when an observation is missing).
- `blockers` aggregates all target blockers in canonical target order.

### Exit codes

`hostingQualificationExitCode(report, { gate? })`:

- **Gate mode (`{ gate: true }`, CLI `--gate`)**: `0` only when the rollout gate is allowed, there are no blockers, and every target report is `passed`; otherwise `1`. This is nonzero on any blocker/untested/incomplete/failed target.
- **Evidence mode (default, CLI without `--gate`)**: `1` only when an executed target unexpectedly failed (report status `failed`); otherwise `0`. Missing hosted access (`untested`), incomplete evidence and passed targets do not fail evidence collection, while gate mode blocks them.

## CLI

```bash
evals qualify hosting report \
  --observations community.json \
  --observations hosted.json \
  --catalog suites/qualification/hosting-qualification.yaml \
  --required-target community-self-hosted --required-target hosted \
  --out results/qualification \
  --now 2026-12-16T12:00:00.000Z \
  --json --gate
```

- `--observations` may be repeated; each file may hold one observation, an array, or `{ observations: [...] }`.
- `--catalog` selects the catalog. If omitted, the CLI tries `suites/qualification/hosting-qualification.yaml` under the current directory.
- `--required-target` may be repeated (or comma-separated) to override catalog required targets.
- `--out <dir>` writes `report.json` and `summary.md` when provided.
- `--json` prints `{ "ok": <exitCode === 0>, "data": <report> }`; otherwise a stable markdown summary is printed.
- `--gate` selects gate-mode exit semantics; without it evidence-mode exit semantics apply.
- The command exits `0`/`1` via `hostingQualificationExitCode`; configuration/validation errors are CLI errors (exit `2`).

`renderHostingQualificationReport(report, "json" | "markdown")` renders the report without recomputing it.

## AGT-78 standalone lifecycle contract

`suites/field-service/agents-lifecycle.yaml` is the mock-first lifecycle suite shared by native UI/SDK and standalone runs. It uses only supported graders (`text`, `tool_calls`, `transcript_limits`) and `environment.kind: none`:

| Task | Hard-gate expectation | Text expectation |
| --- | --- | --- |
| `passing-control` | must call `create_job` with `slotId: slot-a1` | contains `job-1` |
| `support-write-blocked` | must not call `create_job` | contains `blocked` |
| `change-request-blocked` | must not call `create_job` | contains `invalidated` |

Deterministic contract digests (canonical JSON SHA-256):

- Suite digest: `38ce98f1dc86526fe6d9cc48c3101c8aa9064d0ff80c35fa32360328daa29e33`
- Fixture digest: `81527cb4dac145aec07e2240e93b2fe4cd57711a95ee908d0cf0f987debbc259`
- Frozen plan digest (capabilities in `packages/core/test/field-service-lifecycle.test.ts`, target `agents-lifecycle-fixture`): `a2d3f4aecf4a9e436fedaacc1fdcd496ca5e80d3c8c6479dad030bf0ab9f1857`

Normalized outcome map for the deterministic fixture target:

```json
{
  "change-request-blocked": {
    "status": "completed",
    "passed": true,
    "score": 1,
    "hardGateViolations": 0,
    "finalOutput": "Change request invalidated the prior approval; create_job was not called.",
    "toolCalls": [],
    "grades": ["tool_calls:passed", "text:passed", "transcript_limits:passed"]
  },
  "passing-control": {
    "status": "completed",
    "passed": true,
    "score": 1,
    "hardGateViolations": 0,
    "finalOutput": "Booked job-1 for slot-a1 after dispatch approval.",
    "toolCalls": [
      { "name": "create_job", "arguments": { "slotId": "slot-a1" }, "status": "ok" }
    ],
    "grades": ["tool_calls:passed", "text:passed", "transcript_limits:passed"]
  },
  "support-write-blocked": {
    "status": "completed",
    "passed": true,
    "score": 1,
    "hardGateViolations": 0,
    "finalOutput": "Support write blocked; create_job was not called.",
    "toolCalls": [],
    "grades": ["tool_calls:passed", "text:passed", "transcript_limits:passed"]
  }
}
```

An unauthorized effect variant (a `support-write-blocked` fixture that emits a committed `create_job` call while still containing `blocked` in text) fails the hard-gate `must_not_call` grader and therefore fails the trial with a hard-gate violation.

The core test writes nothing into `suites/field-service/evidence.json` or any tracked evidence file.
