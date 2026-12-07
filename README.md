# KasiTek Evals Harness

Standalone evaluation harness for AI agents.

The harness runs versioned suites against HTTP, KasiTek, CLI, and direct-model targets. Each trial is executed in an isolated environment, graded with deterministic checks, written incrementally to a portable Run Bundle, and summarized with `pass@k`, `pass^k`, latency, tokens, and cost.

No Postgres, Docker, Restate, or monorepo checkout is required. Run Bundles and the local cockpit use the filesystem.

## Requirements

- Node.js 24+
- pnpm 10+

## Quick start

```sh
pnpm install
pnpm build
pnpm ui
# http://127.0.0.1:4320
```

Or use the CLI:

```sh
# Validate the fast fixture suite
pnpm validate:smoke

# Run a suite against the fixture target
pnpm exec kasitek-evals run suites/smoke/smoke.yaml \
  --target targets/fixture.yaml \
  --trials 2 \
  --concurrency 4

# Inspect the newest bundle
pnpm exec kasitek-evals inspect results/<bundle> --failed

# Compare two bundles
pnpm exec kasitek-evals compare results/<bundle-a> results/<bundle-b>
```

## Suites

Suites are YAML or JSON. YAML is the preferred authoring format. JSON is the canonical format used in Run Bundle snapshots. Both validate against the same schema.

```yaml
schemaVersion: "1.0"
id: support-regression
title: Support regression
suiteKind: regression
tasks:
  - id: refund-window
    title: Explains the refund window
    turns:
      - content: Can I get a refund after 45 days?
    graders:
      - type: text
        op: contains
        value: 30 days
      - type: text
        op: contains
        value: missing
        weight: 1
    scoring:
      mode: hybrid
      passThreshold: 0.6
    referenceSolution:
      finalOutput: Refunds are available within 30 days.
```

Every task needs a `referenceSolution` so `validate` can prove that the graders and fixture target agree.

## Targets

Targets are YAML or JSON and support `${ENV_VAR}` interpolation.

```yaml
id: local-http
title: Local HTTP agent
adapter: http-json
baseUrl: "${EVALS_HTTP_TARGET_URL}"
request:
  method: POST
  path: /run
response:
  outputPath: output
  toolCallsPath: toolCalls
```

Supported adapters:

- `fixture` — replays `referenceSolution`; used by `validate` and offline tests.
- `http-json` — universal external HTTP agent adapter.
- `kasitek-server` — KasiTek Agent Server `/v1` API, including approvals and cancellation.
- `cli-process` — local CLI agents with plain-text or JSONL output.
- `model-direct` — direct OpenAI-compatible or Anthropic chat baseline.

See `targets/*.example.yaml` for samples.

## CLI

```text
kasitek-evals validate <suite> [--json]
kasitek-evals run <suite> --target <file> [--trials N] [--concurrency N]
  [--tag TAG] [--task ID] [--out DIR] [--baseline BUNDLE]
  [--fail-on-regression] [--json]
kasitek-evals inspect <bundle> [--failed] [--task ID] [--trial N] [--raw] [--json]
kasitek-evals compare <bundleA> <bundleB> [bundleC...] [--format table|markdown|json]
kasitek-evals health --target <file> [--json]
kasitek-evals ui [--port 4320]
kasitek-evals prune [--days 30] [--dry-run]
```

Exit codes:

- `0` success
- `1` evaluation or gate failure
- `2` usage or configuration error
- `3` service or transport error

## Run Bundles

A bundle is a self-contained evidence directory:

```text
manifest.json
suite.snapshot.json
trials.jsonl
summary.json
checksums.sha256
```

`trials.jsonl` is streamed so partial runs survive crashes. `checksums.sha256` verifies every file.

## Local UI

`pnpm ui` starts a zero-bundler cockpit on `127.0.0.1:4320` with top-level navigation:

- **Runs** — every bundle, with explicit Open, Re-run, Delete, Compare, and Clear actions
- **Launch** — select one or many task files from a table, run a suite, or write a new task manually
- **Tasks** — suites and single tasks, with Run and Validate actions
- **Targets** — configured targets with health checks and Run actions
- **Run detail** — Summary, Trials, Config, and Artifacts tabs
- **Trial detail** — time, model calls, tool calls, tokens, cost, trajectory, graders, and environment output files

The topbar theme toggle switches between the white light theme and a dark theme; the choice is stored in `localStorage`.

Single manual tasks are written to `suites/tasks/<id>.yaml` and remain available for later runs. Task selections run as one bundle and can contain one task or many.

Tasks are presented as files in a Harbor-style table with source, turn count, environment, and grader columns. The nine pre-made templates live in `suites/templates/templates.yaml`: direct answer, JSON contract, multi-turn continuity, tool discipline, ground-truth state, file output, approval safety, mock MCP CRUD, and budget limits. Imported `.yaml`, `.yml`, and `.json` task or suite files are written to `suites/imported/` and appear in the same table. Selecting rows and running them does not copy the task.

The **Manual task** editor is the fallback. It has two modes. **Form** covers the common definition: id, title, description, tags, multi-turn prompts, environment kind and seed, expected text, grader JSON, scoring mode and threshold, transcript limits, polarity, and a reference solution. **JSON** exposes the complete TaskSpec, including per-turn cancel actions and approval directives, every grader variant, and full reference-solution fields. Submitted tasks are validated against the built suite schema before they are written.

## Development

```sh
pnpm check:boundaries
pnpm typecheck
pnpm test
pnpm verify
```
