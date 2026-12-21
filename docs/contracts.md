# Contracts

## Suite schema

`schemaVersion` is `"1.0"`.

Required suite fields: `id`, `title`, `suiteKind`, `tasks`.

Required task fields: `id`, `title`, `turns`, `graders`.

A task may define `tags`, `polarity`, `environment`, `scoring`, and `referenceSolution`.

Turns are ordered:

```yaml
turns:
  - content: My order is A-1.
  - content: What is my order?
  - content: Cancel this turn.
    action: cancel
    approvals:
      - tool: refund_create
        decision: deny
```

## Graders

Text:

- `exact`
- `contains`
- `not_contains`
- `regex`
- `json_schema`

Tool calls:

- `must_call`
- `must_not_call`
- `arg_match`
- `count_bounds`

Outcome state:

- `equals`
- `exists`
- `not_exists`
- `contains`
- `length`

Other:

- `transcript_limits`
- `approval_behavior`
- `llm_rubric` (opt-in rubric judge; skipped by default `gradeTrial` and in the standalone CLI, where a required rubric fails capability admission because no judge provider is wired; use an embedded host with a qualified judge provider)

Every grader may set `weight` and `hardGate`. A hard-gate failure always fails the task.

Scoring modes:

- `all` — every counted grader must pass.
- `weighted` — weighted score against the threshold.
- `hybrid` — weighted score plus hard-gate short-circuiting.

## Verification and reliability

A graded trial records per-assertion `verifications` (`VerifierAssertionResult`)
including verifier version/spec digest, expected and actual conditions,
timestamp, immutable evidence references and an `errorCategory`
(`assertion_failed`, `permission_denied`, `interrupted`, `unavailable_evidence`,
`verifier_error`, `not_applicable`). A compact `verificationSummary` rolls up
status and error-category counts. `regradeTrialEvidence` and
`regradeRecording` recompute grades and verifier results purely from immutable
evidence without invoking a target.

`TaskSummary.reliability` summarizes independent repeats (retries of one
`trialId` collapsed): pass frequency, flakiness, failure distribution and
population statistics (`mean`, `variance`, `stdDev`, `min`, `max`, `p50`,
`p95`) for latency and observed cost/tokens/model calls. Unknown metrics are
omitted, not zeroed. See
[Verification assertions and reliability](verification-and-reliability.md).

## Evaluation environment schema

`schemaVersion` is `"1.0"`. Portable definitions contain references only (no credentials, secret
values or executable shell text) and are scoped to a workspace. Lifecycles are `connected`
(existing authorised connection, no reset/provisioning), `ephemeral` (pinned runtime reference and
digest, no connection reuse) and `persistent` (explicit `testOnly: true` server with
`verified-reset`). Tool policy (`real`, `disabled`, `mock`, `simulation`, `replay`) is separate from
lifecycle and is always reported with its effective mode. Host-local bindings and runner capabilities
are stored separately and carry secret references only. See
[Evaluation environments](evaluation-environments.md) for fields, blockers and API/CLI flows.

## Target adapter

Adapters expose `id`, `capabilities`, `healthCheck`, and `runTrial`.

Capabilities: `transcript`, `toolCalls`, `multiTurn`, `mcpEndpoint`, `approvals`, `cost`.

Graders that need an unsupported capability report `skipped`, not `failed`.

## Run Bundle

```text
manifest.json
suite.snapshot.json
trials.jsonl
summary.json
checksums.sha256
```

`manifest.json` records the target config with credentials redacted, suite identity, harness version, cli args, git revision, and runtime environment.

`summary.json` records per-task and overall `pass@1`, `pass@k`, `pass^k`, mean score, hard-gate violations, p50/p95 latency, model calls, tool calls, tokens, cost, and cost per passed task, plus coverage and eligibility. A completed `evals run` exits `0` unless a hard-gate violation occurs (or `--baseline ... --fail-on-regression` detects a drop); use `evals report <bundle>` for the portable verdict exit code, or `evals inspect <bundle> --failed` to exit `1` when any trial failed.

Each trial also records a `metrics` block (`latencyMs`, `modelCalls`, `toolCalls`, tokens, cost), an ordered `trajectory` of messages/model calls/tool calls/approvals, and an `environmentOutcome` whose `state.files` contains files written by file-producing environments.

## Statistics

`pass@k` uses the unbiased estimator:

```text
1 - C(n - c, k) / C(n, k)
```

`pass^k` uses the exact all-k-passed rate when `n === k`, otherwise:

```text
(c / n)^k
```

## Portable report exit codes

`evals report <bundle>` emits a versioned machine report (`verdict`, `exitCode`).
Automation must read those fields rather than parse prose:

| verdict | exit code | meaning |
| --- | --- | --- |
| `passed` | 0 | complete coverage, thresholds met, no critical violations |
| `failed` | 1 | critical violation or below-threshold gradable result |
| `invalid` | 2 | bundle/config cannot be verified as committed evidence |
| `incomplete` | 3 | observations/coverage missing; neither pass nor fail |
| `cancelled` | 130 | run cancelled before completion |

The machine-readable copy of this mapping is `PORTABLE_REPORT_EXIT_CODES`
in `@kasitek/evals-core`.

## Server pairing

Standalone Spectra server pairing uses a versioned `1.0` protocol between a standalone `evals serve` evaluation server and the hosted Spectra API/browser. Admin CLI commands create expiring one-time codes for an exact issuer, workspace, pinned server URL and cumulative local permission ceiling (`read < run < write < manage`). Pairing and access tokens are ES256 JWTs issued by the pinned Spectra pairing issuer with `iss`, `aud` (`[serverId, serverUrl]`), `sub`/account + Ory identity claims, `workspace`, `product: "spectra"`, `token_use` (`pairing` | `access`), `pairing`, `server_id`, `server_url`, `server_key_thumbprint`, scoped `permissions`, `cnf.jkt` and TTL `<= 300s`. Direct requests use RFC 9449 `Authorization: DPoP <token>` plus a `DPoP` proof (`htm`, `htu`, `iat`, `jti`, `ath`) and persistent replay guards; browser keys are non-extractable IndexedDB CryptoKeys. Discovery is served at `/.well-known/spectra-server-pairing` and `/.well-known/spectra-server-pairing/jwks` on the Spectra issuer origin. See [server-pairing.md](server-pairing.md) for the full flow, error codes, storage/migration rules, rotation and revocation.

## Trajectory evidence

ATIF v1.8 remains the portable baseline trajectory format. New captures may
also carry ATIF v2.0 evidence on `TrialExecution.atifV2` with append-only
`events` and consolidated `trajectories` documents, per-run warnings/losses
and field-level coverage. Run summaries expose `metricCoverage` and omit
unknown counts (for example `modelCalls` for opaque HTTP targets) instead of
inferring them from turns. See
[Trajectory evidence and ATIF v2 capture](trajectory-evidence.md) for the
pinned schemas, counting rules, bundle artifacts, and upgrade process.
