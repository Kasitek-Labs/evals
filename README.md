# evals

Standalone evaluation harness for AI agents.

The harness runs versioned suites against agent servers, HTTP agents, CLIs, and direct-model targets. Each trial is executed in an isolated environment, graded with deterministic checks, written incrementally to a portable Run Bundle, and summarized with `pass@k`, `pass^k`, latency, tokens, and cost.

Attached mode needs no Postgres, Docker, or monorepo checkout: connect to an already-running agent server and select an agent. The optional managed runtime can start a local Docker/Podman agent-server stack. Run Bundles and the local cockpit use the filesystem.

> Repository: [`iamenochchirima/evals`](https://github.com/iamenochchirima/evals). The workspace package remains `kasitek-evals-harness` and the CLI remains `kasitek-evals` until release; only the repository and checkout directory use the unprefixed name.

## Related repositories

- [`agent-runtime`](https://github.com/iamenochchirima/agent-runtime) — embeddable agent loop and contracts.
- [`agent-server`](https://github.com/iamenochchirima/agent-server) — server that runs and grades agents.
- [`execution-engine`](https://github.com/iamenochchirima/execution-engine) — durable execution backend for engine mode.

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

# Connect to a running agent server
pnpm exec kasitek-evals connect http://127.0.0.1:3100 \
  --api-key dev-key \
  --label "Local agent server"

# List the authenticated tenant's agents
pnpm exec kasitek-evals agents

# Apply an agent profile and deploy an eval agent
pnpm exec kasitek-evals profile apply profiles/faq-agent.json \
  --connection <connection-id>

# Run a suite against the selected agent
pnpm exec kasitek-evals run suites/templates/templates.yaml \
  --connection <connection-id> \
  --agent <agent-id> \
  --task direct-answer \
  --trials 1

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

## Agent servers

The primary UI flow is connection-based, not target-file-based.

1. Open **Agents**.
2. Enter the agent-server URL and API key, choose **Sign in with browser**, or use **Connect local** for the default local server.
3. The harness lists agents for the authenticated tenant.
4. Apply an agent profile, or select an existing agent.
5. Open **Launch**, select tasks and the agent, and run.

Connections are stored in `.runtime/connections.json`; credentials are never written to run bundles. The CLI equivalents are `connect`, `connections`, `agents`, and `run --connection <id> --agent <id>`.

`connect --browser` uses OAuth 2.0 Authorization Code + PKCE against an agent server that exposes the eval OAuth bridge.

## Agent profiles

An agent profile is a declarative eval agent:

```json
{
  "schemaVersion": "1.0",
  "id": "faq-agent",
  "title": "FAQ Agent",
  "agent": {
    "name": "Eval · FAQ Agent",
    "instructions": "Answer only from the policy library.",
    "model": { "model": "openrouter/free" },
    "knowledgeBases": [
      {
        "name": "Eval FAQ policies",
        "documents": ["fixtures/faq/*.md"],
        "citationMode": "document"
      }
    ]
  }
}
```

`profile apply` is idempotent. It creates the knowledge base, uploads fixture documents, waits for indexing, creates or versions the agent, and deploys it. A stable eval agent is reused for the same profile; changed profiles create a new version.

The example is `profiles/faq-agent.json`, with policies in `profiles/fixtures/faq/` and scenarios in `suites/faq/faq.yaml`.

## Managed runtime

The **Agents** page can start a local agent-server stack from the sibling `agent-server` checkout. The lite profile runs Postgres, API, worker, and knowledge worker; the full profile adds the execution engine. Docker or Podman must be installed and its daemon must be running.

```sh
pnpm exec kasitek-evals runtime start --profile lite
pnpm exec kasitek-evals runtime list
pnpm exec kasitek-evals runtime logs <runtime-id>
pnpm exec kasitek-evals runtime stop <runtime-id>
```

The managed stack gets a random eval API key and tenant at startup, and its connection is stored like any attached connection. Run Bundles record the runtime mode, server version, agent version, deployment, and profile hash.

## Targets

Target files remain supported for CI and automation. They are YAML or JSON and support `${ENV_VAR}` interpolation.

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
kasitek-evals connect <url> --api-key <key> [--label NAME] [--json]
kasitek-evals connect <url> --browser [--label NAME] [--json]
kasitek-evals connections [--json]
kasitek-evals agents [--connection ID] [--json]
kasitek-evals profile list [--json]
kasitek-evals profile apply <file> --connection <id> [--json]
kasitek-evals run <suite> --connection <id> --agent <id> [--trials N] [--concurrency N]
  [--tag TAG] [--task ID] [--out DIR] [--json]
kasitek-evals run <suite> --target <file> [--trials N] [--concurrency N]
  [--tag TAG] [--task ID] [--out DIR] [--baseline BUNDLE]
  [--fail-on-regression] [--json]
kasitek-evals runtime start [--profile lite|full] [--keep] [--json]
kasitek-evals runtime list [--json]
kasitek-evals runtime stop <id> [--keep-volumes] [--json]
kasitek-evals runtime logs <id> [--json]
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
- **Launch** — select one or many task files from a table, choose an agent, run a suite, or write a new task manually
- **Agents** — connect an agent server, inspect agents, apply profiles, and manage a local runtime
- **Tasks** — suites and single tasks, with Run and Validate actions
- **Targets** — advanced target configs for CI and automation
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
