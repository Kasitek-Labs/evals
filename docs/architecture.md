# Architecture

The harness is a local evaluation runner, not an agent runtime or a hosted service.

```text
contracts -> core -> cli
     |         ^
     |         |
environments  targets
```

## Packages

- `@kasitek/evals-contracts` — public types and JSON schemas. No runtime dependencies.
- `@kasitek/evals-core` — suite loading, validation, redaction, grading, scoring, statistics, Run Bundles, runner, comparison.
- `@kasitek/evals-environments` — per-trial environment providers: `none`, `temp-dir`, `mock-http`, `mock-mcp`.
- `@kasitek/evals-targets` — target adapters: fixture, HTTP JSON, KasiTek Server, CLI process, model direct.
- `@kasitek/evals-cli` — the `kasitek-evals` binary.
- `ui/` — zero-bundler local cockpit and its localhost API.

## Trial lifecycle

1. Filter tasks by tag or task id.
2. Prepare an isolated environment for `(task, trial)`.
3. Execute the target adapter.
4. Snapshot environment state and side effects.
5. Tear the environment down, including on failure or cancellation.
6. Grade the execution with capability-aware deterministic graders.
7. Redact secrets.
8. Append the trial to `trials.jsonl`.
9. Repeat up to the concurrency limit.
10. Write `summary.json` and `checksums.sha256`.

## Failure model

- **Agent failure:** the target returns a completed or failed execution; deterministic graders decide pass/fail.
- **Infrastructure failure:** the adapter throws, times out, or crashes; the runner records a failed trial and can retry up to `infraRetries`.
- **Cancellation:** `SIGINT`/`SIGTERM` aborts active work, tears down environments, writes a summary with status `cancelled`, and finalizes the bundle.

## Isolation

- Every trial gets a fresh environment handle.
- Mock HTTP and MCP servers bind to `127.0.0.1:0`.
- Temp directories are removed on teardown.
- The runner never imports product repositories or uses live user data.
- Secrets are redacted before bundle writes.

## UI

`ui/server.mjs` is a localhost-only Node HTTP server. It reads suites, targets, and bundles from the workspace, and starts CLI runs as child processes. The browser never receives provider credentials.

The UI is organized as pages rather than one long dashboard: Runs, Launch, Tasks, Targets, and Compare. Run detail has Summary, Trials, Config, and Artifacts tabs. The Launch page defaults to a task-file table, with a suite selector and a manual editor as alternates. Selecting one or many rows runs those tasks directly; selections are materialized as temporary suites under `.runtime/suites/`.

Pre-made tasks are a normal suite in `suites/templates/templates.yaml`, so they run without copies. `POST /api/tasks/import` accepts `.yaml`, `.yml`, or `.json` task and suite files, validates them with the same `validateSuite` used by the CLI, and writes them to `suites/imported/`. The table reads `GET /api/tasks`, which flattens each suite into task rows and marks them as template, imported, or suite tasks. Manual tasks are written to `suites/tasks/`.

The manual editor has Form and JSON modes. Both submit a full TaskSpec to `POST /api/tasks`, which validates it with the same `validateSuite` used by the CLI before writing YAML. Form covers the common fields; JSON exposes the complete contract, including turn actions, approval directives, arbitrary grader variants, and full reference solutions.

## Non-goals

- Hosted multi-tenant control plane
- Sandbox provisioning
- LLM-as-judge implementation in `v0.1.0` (contract slot is reserved)
