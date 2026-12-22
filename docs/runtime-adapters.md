# Runtime adapters: Codex and OpenCode native capture

`CodexRuntimeAdapter` and `OpenCodeRuntimeAdapter` implement the versioned
`AgentRuntimeAdapter` contract (`packages/targets/src/runtime-adapters.ts`)
and now parse each runtime's own structured session artifacts instead of
relying only on the shared simplified stdout event protocol.

## Pinned compatibility fixtures

| Runtime | Tested binary | Native format | Parser | Sanitized fixture |
| --- | --- | --- | --- | --- |
| Codex | `codex-cli 0.179.0` | Per-thread rollout JSONL under isolated `CODEX_HOME/sessions/YYYY/MM/DD/` | `codex-native@1.0.0` (`packages/targets/src/codex-native.ts`) | `packages/targets/test/fixtures/codex/` |
| OpenCode | `opencode 2.6.3` | `opencode run --format json` NDJSON stdout (separate stderr) | `opencode-native@1.0.0` (`packages/targets/src/opencode-native.ts`) | `packages/targets/test/fixtures/opencode/` |

Fixtures are synthetic/sanitized captures of the observed event shapes for
those binary versions; see each `fixture-meta.json`. When a newer binary
introduces unknown event/response types, the parser does not guess: it emits a
visible coverage warning, marks affected coverage `partial`, and keeps the
unclassified event out of normalized counts. A version pin mismatch still fails
closed in `resolveVersion`.

The shared simplified stdout parser remains available for documented custom
event protocols (and as a backwards-compatible fallback when an adapter
receives only that legacy event stream), but native rollout/NDJSON artifacts
take precedence whenever present.

## Codex capture

- **Isolation:** each invocation sets `CODEX_HOME` under the isolated trial
  workspace (`<cwd>/.codex-home`), writes the last message to
  `<cwd>/.evals/last-message.txt`, and launches:
  `codex exec --json --skip-git-repo-check --cd <cwd> -o <last-message> <prompt>`.
- **Rollout collection:** after the run, only `.jsonl` files below the scoped
  `sessions/` directory are collected (bounded by file count/bytes). Root and
  authorized child rollouts are linked via `session_meta` thread/parent IDs;
  `subagent_history_start_ordinal` avoids replaying copied parent prefixes.
- **Counts:** actual model calls come from observed assistant output/tool-call
  groups and closed usage records/boundaries — never from transport/log line
  counts or token-count events alone. Tool calls retain call IDs, arguments,
  outputs, status and metadata; child sessions are attached with lineage
  extension metadata and their usage is included once.
- **Usage:** OpenAI Responses inclusive semantics are preserved
  (`input_tokens` includes cached input tokens; `output_tokens` includes
  reasoning tokens), including cache read/write and reasoning counts.
  Per-call `token_usage_record` usage is retained on steps; cumulative
  `token_count` totals are reconciled against per-call sums with a warning on
  disagreement.
- **Resumed sessions:** before launch the adapter snapshots rollout line counts
  and hashes. After the run only appended events are normalized/charged, and
  cumulative usage/cost deltas are computed against the snapshot. Counter
  resets, missing baseline cost/usage, changed prefixes and interrupted final
  lines are reported explicitly; when attribution cannot be separated reliably,
  token/cost totals are omitted (marked unavailable) instead of guessed.
- **Compaction/aborts:** context compaction is recorded without recounting
  copied history; `turn_aborted` marks the capture partial/incomplete.
- **Prompt preservation:** if an older rollout omits the user event, the
  submitted prompt is preserved with source metadata
  (`harness_submitted_prompt`) instead of being claimed as a runtime event.

## OpenCode capture

- **Isolation:** each invocation runs in its isolated workspace with `HOME`
  and `XDG_{DATA,CONFIG,CACHE,STATE}_HOME` redirected below the workspace, and
  invokes `opencode run --format json --thinking [--auto] <prompt>` with stdout
  and stderr separated by the runner.
- **Structured parsing:** `step_start`/`step_finish` delimit model calls; text,
  reasoning and tool parts are grouped per step; user events supply the prompt
  when present, otherwise the submitted harness prompt is preserved and marked
  `harness_submitted_prompt`. Unfinished steps remain incomplete with a
  warning, and malformed/trailing lines or unknown event types produce partial
  coverage warnings.
- **Tool state:** `tool` parts capture tool name, call ID, arguments, output or
  error, status and timing; errored/pending calls stay distinct.
- **Usage normalization:** OpenCode's disjoint buckets are normalized to ATIF
  inclusive token accounting:
  `input_tokens = tokens.input + cache.read + cache.write`,
  `output_tokens = tokens.output + reasoning`,
  with cache read/write and reasoning preserved separately. Runtime-reported
  cost is kept with `costSource: "reported"`; absent metrics stay unknown.
- **Error events:** OpenCode `error` events become redacted execution errors;
  partial traces built before the error remain captured.

## Artifacts and validation

Both adapters build deterministic `events` and consolidated `trajectories`
ATIF v2.0 NDJSON documents from the same normalized session (shared builder in
`@kasitek/evals-contracts`) and attach them as `TrialExecution.atifV2` with
`source: "native"`, `captureMode: "post_run"`, parser/producer version, coverage
and warnings. Documents are validated against the pinned ATIF v2 schema before
return, and bundle persistence writes the `.atif.jsonl`/`.atif-e.jsonl` files
plus the versioned capture manifest and checksums described in
[trajectory-evidence.md](trajectory-evidence.md). Raw secrets are redacted
through the adapter's redaction callbacks before normalized evidence is built.

## Running CLI runtime targets

`evals run --target <file>` accepts `adapter: codex` and `adapter: opencode` directly. Both wrap the versioned runtime adapter contract with an isolated per-trial workspace, pinned CLI version check, redacted native ATIF v2 capture, workspace diff, test/verifier output and exit status in `TrialExecution.runtimeEvidence`:

```yaml
id: codex-example
title: Local Codex CLI agent
adapter: codex
command: codex
version: "0.179.0"
timeoutMs: 180000
```

OpenCode is the same shape with `adapter: opencode` and `version: "2.6.3"`. Use `options.files` to seed a disposable workspace and `options.autoApprove` (OpenCode) or `options.resumeLast` / `options.resumeSessionId` (Codex) for runtime-specific controls. Secrets come from the host process environment or target `env`/`secrets` and are scrubbed from persisted evidence.

Configure an independent verifier to run in the same isolated workspace after the agent exits (never through a shell, with a minimal environment, timeout, redacted output and nonzero-exit failure):

```yaml
options:
  files:
    src/app.ts: |
      export const value = 1;
  verifier:
    command: node
    args: ["--test"]
    timeoutMs: 60000
```

`options.hostAuthSeed: true` copies host-local CLI auth/config files into the isolated workspace as pre-existing baseline files (so they are excluded from the workspace diff and removed with the workspace; `CODEX_HOST_AUTH_FILE` / `CODEX_HOST_CONFIG_FILE` and `OPENCODE_HOST_AUTH_FILE` / `OPENCODE_HOST_CONFIG_FILE` override the default paths).

Hosted Spectra exposes the same `codex` and `opencode` target kinds; they require an authorized local/private runner (or an ephemeral sandbox environment) and fail closed when no compatible runner is available.

## Agno AgentOS target adapter

`AgnoAgentOSClient` and `AgnoAgentOSTargetAdapter` (`packages/targets/src/agno-agentos.ts`)
target the real Agno AgentOS REST surface rather than a generic `/v1/run` stub:

- health checks read `/health` and list `/agents`; deployment reads/creates `/components/{id}`,
  creates new published versions through `POST /components/{id}/configs`, and is idempotent when
  the current config matches;
- invocation sends multipart `POST /agents/{agentId}/runs` with `message`, `stream=false` and a
  trial-scoped `session_id`, then maps final content, messages, `tools` calls/results and reported
  metrics into the canonical `TrialExecution` contract with credential redaction and external
  run/session correlation;
- installation/execution works against any AgentOS base URL; Spectra's ephemeral Agno runner
  deploys the pinned `runtimeKind=agno` profile, passes workspace provider credentials and a
  per-trial OTLP scope token only as host-local container env, and cleans up the lease afterwards.

## Live matrix status

Offline contract/fixture verification is implemented and covered by tests
(`packages/targets/test/codex-native.test.ts`,
`opencode-native.test.ts`, `runtime-adapters.test.ts`, `runtime-target.test.ts`).
No paid provider call is made by the automated test suite.

On 2026-12-22 the runtime targets were also exercised live on a local host using
a disposable workspace and an authorized host OpenRouter credential (not CI):

- **Codex 0.179.0** via `evals run` and hosted Spectra (host auth/config seeded
  as baseline files, `workspace-write` sandbox) edited `greet.js`, ran the
  independent verifier (`exit 0`, captured stdout), reported a workspace diff
  containing only `modified:greet.js`, and produced native ATIF v2 documents
  (`spectra-codex-native@1.0.0`, 7 projected steps, 5 model calls, 6 tools).
- **OpenCode 2.6.3** via `evals run` and hosted Spectra (isolated XDG/HOME,
  `--auto`) edited `greet.js`, ran the same independent verifier (`exit 0`),
  reported `modified:greet.js` only, and produced native ATIF v2 documents
  (`spectra-opencode-native@1.0.0`, 4 projected steps, real read/edit/shell
  tool calls, reported cost/token usage).
- **Agno 3.3.5 AgentOS** via hosted Spectra ephemeral environment: deployed a
  pinned Agno profile through `/components`, executed `multiply` (`21 * 19 = 399`)
  with a real model call and per-trial OTLP env, attached converted ATIF v2
  evidence and a 4-step trajectory, and cleaned up the container/lease with no
  secret leakage.

Resumed Codex and interrupted/cancelled OpenCode live scenarios with authorized
budgets remain opt-in and are not part of the automated suite.

```bash
pnpm build
pnpm exec vitest run \
  packages/targets/test/codex-native.test.ts \
  packages/targets/test/opencode-native.test.ts \
  packages/targets/test/runtime-adapters.test.ts
```
