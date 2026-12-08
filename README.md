# evals

**Measure agent quality, not vibes.**

`evals` runs versioned suites against real agents, grades every trial deterministically, and writes a portable evidence bundle. It can test an [`agent-server`](https://github.com/iamenochchirima/agent-server) tenant, an arbitrary HTTP agent, a CLI process, or a direct model baseline.

No Postgres. No Docker. No monorepo checkout. Attached mode only needs a running agent server and an API key.

## Where it fits

```mermaid
flowchart TB
  subgraph Clients["Clients"]
    UI["Operator UI"]
    SDK["API clients / SDKs"]
    EV["evals"]
  end

  subgraph Server["agent-server"]
    API["REST + SSE API"]
    STATE["agents · sessions · runs"]
    OUTBOX["outbox / dispatcher"]
    WORKER["workers"]
  end

  subgraph Runtime["agent-runtime"]
    LOOP["agent loop"]
    CTX["context · policy · budgets"]
    PORTS["model · tool · MCP adapters"]
  end

  ENGINE["execution-engine<br/>leases · steps · journal"]
  MODELS["model providers"]
  TOOLS["tools · MCP · knowledge"]

  UI --> API
  SDK --> API
  EV -->|run + grade| API
  API --> STATE --> OUTBOX
  OUTBOX -->|inline / queue| WORKER
  OUTBOX -->|engine mode| ENGINE
  ENGINE -->|lease| WORKER
  WORKER --> LOOP --> CTX --> PORTS
  PORTS --> MODELS
  PORTS --> TOOLS

  classDef current fill:#fff3cd,stroke:#b8860b,stroke-width:2px
  class EV current
```

## What a run produces

```mermaid
flowchart LR
  SUITE["suite"] --> RUNNER["runner"]
  RUNNER --> TARGET["target adapter"]
  TARGET --> TRIALS["trials"]
  TRIALS --> GRADERS["graders"]
  GRADERS --> SUMMARY["summary<br/>pass@k · pass^k · latency · cost"]
  SUMMARY --> BUNDLE["Run Bundle"]
  BUNDLE --> INSPECT["inspect / compare / UI"]
```

- **Suite** — versioned tasks and graders in YAML or JSON.
- **Trial** — one task execution in an isolated environment.
- **Run Bundle** — `manifest.json`, suite snapshot, streamed `trials.jsonl`, summary, checksums.
- **Gate** — compare against a baseline and fail CI on regression.

## Quick start

```bash
pnpm install
pnpm build
pnpm ui
# http://127.0.0.1:4320
```

Or attach to a running agent server from the CLI:

```bash
pnpm exec evals connect http://127.0.0.1:3100 \
  --api-key dev-key \
  --label "Local agent server"

pnpm exec evals agents

pnpm exec evals run suites/templates/templates.yaml \
  --connection <connection-id> \
  --agent <agent-id> \
  --trials 1

pnpm exec evals inspect results/<bundle> --failed
pnpm exec evals compare results/<bundle-a> results/<bundle-b>
```

Connections live in `.runtime/connections.json`. Credentials are never written into run bundles.

## A suite is just a file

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
    scoring:
      mode: hybrid
      passThreshold: 0.6
    referenceSolution:
      finalOutput: Refunds are available within 30 days.
```

Every task needs a `referenceSolution` so `validate` can prove the graders and fixture target agree.

## Target adapters

| Adapter | What it runs |
|---|---|
| `fixture` | Replays the reference solution offline |
| `http-json` | Any HTTP agent with a JSON request/response |
| `agent-server` | Agent Server `/v1` API, including approvals and cancellation |
| `cli-process` | Local CLI agents with plain-text or JSONL output |
| `model-direct` | OpenAI-compatible or Anthropic chat baseline |

Target files support `${ENV_VAR}` interpolation. See `targets/*.example.yaml`.

## Agent connections and profiles

The cockpit is profile-first:

1. Open **Agents**. The header button reads **Connect** when no server is reachable, **Reconnect** when saved servers are offline, and **Connected** when at least one is healthy.
2. Click it to open **Connect a server**:
   - choose a saved server;
   - start a local lite/full server;
   - connect an existing server with a URL and API key;
   - use local development credentials; or
   - sign in with browser OAuth + PKCE.
3. Open an agent profile. Its readiness panel shows whether the scenario suite is bound and whether the selected server is online.
4. Click **Run**, choose the scenarios and an online server, and start. The profile is applied or updated automatically before the run.

An agent profile is a declarative eval agent: instructions, model, knowledge bases, fixtures, and deployment. `evals profile apply` is idempotent; changed profiles create a new agent version. Profile defaults are stored in `.runtime/profiles.json`, not in the profile file.

The agent server is multi-provider. A profile names the model; the credential lives on the server, either in its provider settings or in the server environment:

- OpenRouter — `OPENROUTER_API_KEY`, or `OPENAI_BASE_URL=https://openrouter.ai/api/v1` with `OPENAI_API_KEY`.
- OpenAI-compatible providers (OpenAI, DeepSeek, OpenCode, custom) — `OPENAI_API_KEY` and, where needed, `OPENAI_BASE_URL`.
- Anthropic, Google Gemini, and OpenCode presets — configure the provider credential on the agent server.

The managed lite/full stack starts with a fresh tenant and no model-provider credential, so its first model-backed run needs one configured on that server. The readiness message names the provider the profile's model needs.

Profile **Settings → Model provider** provides the full selector: provider preset, base URL, default model, API key, and a test action. The managed runtime uses an admin bootstrap key so the selector can save these credentials; attached servers need an admin API key for provider changes. Provider credentials are stored encrypted on the agent server, never in run bundles.

## Local managed server

The **Connect a server** sheet can start a local `agent-server` stack from the sibling checkout. The `lite` profile runs Postgres, API, worker, and knowledge worker; `full` adds the execution engine. Docker or Podman must be running.

```bash
pnpm exec evals runtime start --profile lite
pnpm exec evals runtime list
pnpm exec evals runtime logs <runtime-id>
pnpm exec evals runtime stop <runtime-id>
```

The stack gets a random eval API key and tenant, and its connection is stored like any attached server. Bundles record the runtime mode, server version, agent version, deployment, and profile hash.

## Run bundle

```text
manifest.json
suite.snapshot.json
trials.jsonl
summary.json
checksums.sha256
```

`trials.jsonl` is streamed so partial runs survive crashes. `checksums.sha256` verifies every file.

## Local UI

`pnpm ui` starts the zero-bundler cockpit on `127.0.0.1:4320`:

- **Agents** lists profiles with latest score, delta, scenario count, release count, and trend.
- **Profile** shows readiness, score trend, and tabs for **Scenarios**, **Releases**, and **Settings**.
- **Run** selects scenarios and an online server, then applies the profile and starts the evaluation.
- **Connect a server** manages saved servers, health, local lite/full servers, API keys, and OAuth.
- **Settings → Model provider** selects OpenAI, OpenRouter, Anthropic, Gemini, DeepSeek, OpenCode, or a custom OpenAI-compatible provider and tests the credential.
- Run and trial drill-downs keep the bundle evidence and comparison views.
- Runs that are not linked to a profile stay available under **Unlinked runs**.

## CLI essentials

| Command | Purpose |
|---|---|
| `evals validate <suite>` | Validate tasks, graders, and reference solutions |
| `evals connect <url>` | Attach an agent server |
| `evals agents` | List agents for the connection |
| `evals profile apply <file>` | Create or update an eval agent |
| `evals run <suite> --connection <id> --agent <id>` | Run against an attached agent |
| `evals run <suite> --target <file>` | Run against an HTTP/CLI/model target |
| `evals inspect <bundle>` | Inspect failures and raw trials |
| `evals compare <a> <b>` | Compare summaries |
| `evals ui` | Open the local cockpit |

Exit codes: `0` success, `1` evaluation or gate failure, `2` usage/config error, `3` transport/service error.

## Documentation

- [Architecture](docs/architecture.md)
- [Contracts and schemas](docs/contracts.md)
- [Run results](results/README.md)

- [Security policy](SECURITY.md)

## Related repositories

- [`agent-runtime`](https://github.com/iamenochchirima/agent-runtime) — embeddable agent loop and contracts.
- [`agent-server`](https://github.com/iamenochchirima/agent-server) — control plane and primary evaluation target.
- [`execution-engine`](https://github.com/iamenochchirima/execution-engine) — durable execution backend for engine mode.
