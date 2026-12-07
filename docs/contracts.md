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
- `llm_rubric` (reserved; skipped in `v0.1.0`)

Every grader may set `weight` and `hardGate`. A hard-gate failure always fails the task.

Scoring modes:

- `all` — every counted grader must pass.
- `weighted` — weighted score against the threshold.
- `hybrid` — weighted score plus hard-gate short-circuiting.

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

`summary.json` records per-task and overall `pass@1`, `pass@k`, `pass^k`, mean score, hard-gate violations, p50/p95 latency, model calls, tool calls, tokens, cost, and cost per passed task.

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
