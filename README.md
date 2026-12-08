# evals

Standalone evaluation harness for AI agents.

The harness runs versioned suites against agent servers, HTTP agents, CLIs, and direct-model targets. Each trial is executed in an isolated environment, graded with deterministic checks, written incrementally to a portable Run Bundle, and summarized with `pass@k`, `pass^k`, latency, tokens, and cost.

Attached mode needs no Postgres, Docker, or monorepo checkout: connect to an already-running agent server and select an agent. The optional managed runtime can start a local Docker/Podman agent-server stack. Run Bundles and the local cockpit use the filesystem.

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
pnpm exec evals connect http://127.0.0.1:3100 \
  --api-key dev-key \
  --label "Local agent server"

# List the authenticated tenant's agents
pnpm exec evals agents

# Apply an agent profile and deploy an eval agent
pnpm exec evals profile apply profiles/faq-agent.json \
  --connection <connection-id>

# Run a suite against the selected agent
pnpm exec evals run suites/templates/templates.yaml \
  --connection <connection-id> \
  --agent <agent-id> \
  --task direct-answer \
  --trials 1

# Inspect the newest bundle
pnpm exec evals inspect results/<bundle> --failed

# Compare two bundles
pnpm exec evals compare results/<bundle-a> results/<bundle-b>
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
pnpm exec evals runtime start --profile lite
pnpm exec evals runtime list
pnpm exec evals runtime logs <runtime-id>
pnpm exec evals runtime stop <runtime-id>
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
- `agent-server` — KasiTek Agent Server `/v1` API, including approvals and cancellation.
- `cli-process` — local CLI agents with plain-text or JSONL output.
- `model-direct` — direct OpenAI-compatible or Anthropic chat baseline.

See `targets/*.example.yaml` for samples.

## CLI

```text
evals validate <suite> [--json]
evals connect <url> --api-key <key> [--label NAME] [--json]
evals connect <url> --browser [--label NAME] [--json]
evals connections [--json]
evals agents [--connection ID] [--json]
evals profile list [--json]
evals profile apply <file> --connection <id> [--json]
evals run <suite> --connection <id> --agent <id> [--trials N] [--concurrency N]
  [--tag TAG] [--task ID] [--out DIR] [--json]
evals run <suite> --target <file> [--trials N] [--concurrency N]
  [--tag TAG] [--task ID] [--out DIR] [--baseline BUNDLE]
  [--fail-on-regression] [--json]
evals runtime start [--profile lite|full] [--keep] [--json]
evals runtime list [--json]
evals runtime stop <id> [--keep-volumes] [--json]
evals runtime logs <id> [--json]
evals inspect <bundle> [--failed] [--task ID] [--trial N] [--raw] [--json]
evals compare <bundleA> <bundleB> [bundleC...] [--format table|markdown|json]
evals health --target <file> [--json]
evals ui [--port 4320]
evals prune [--days 30] [--dry-run]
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

`pnpm ui` starts a zero-bundler cockpit on `127.0.0.1:4320`. The cockpit is profile-first:

- **Agents** — the home page: every agent profile, its bound scenario suite, latest score, trend, and release count. Open a profile or run it directly.
- **Profile** — latest score, delta, score trend, and three tabs:
  - **Scenarios** — the scenarios in the profile's suite, their graders, last result, and per-scenario trend. Validate the suite from here.
  - **Releases** — every linked run bundle, its score, delta versus the previous release, hard-gate count, and Compare/Open actions.
  - **Settings** — bind a scenario suite, choose a default connection, set trials/concurrency, inspect the profile configuration, and deploy it.
- **Environment** — a sheet for agent-server connections, API-key/local/OAuth setup, and the optional managed runtime. New profiles still need a model-provider key on the server.
- **Run** — select all or some scenarios, choose a connection, and start a release. The profile is applied or updated automatically before the run.
- **Run detail** — Summary, Trials, Config, and Artifacts tabs.
- **Trial detail** — time, model calls, tool calls, tokens, cost, trajectory, graders, and environment output files.

Run bundles that are not linked to a profile remain available under **Other runs** on the Agents page.

The topbar theme toggle switches between the white light theme and a dark theme; the choice is stored in `localStorage`.

The CLI still owns task/suite authoring and advanced targets:

- `suites/templates/templates.yaml` contains the nine pre-made templates: direct answer, JSON contract, multi-turn continuity, tool discipline, ground-truth state, file output, approval safety, mock MCP CRUD, and budget limits.
- `suites/tasks/` holds manually authored tasks and `suites/imported/` holds imported task or suite files.
- Target configs under `targets/` remain available to `evals run --target` and CI; they are intentionally not part of the everyday UI.

## Development

```sh
pnpm check:boundaries
pnpm typecheck
pnpm test
pnpm verify
```
