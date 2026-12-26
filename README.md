# Spectra

An open-source evaluation harness for testing AI agent behaviour, reliability, and performance.

Spectra runs versioned YAML or JSON suites against real agents, grades every trial, and writes portable evidence bundles for inspection and regression gating. It works with KasiTek Labs Agent Server as well as arbitrary HTTP agents, CLI processes, and direct model baselines.

## Features

- **Declarative suites:** Define multi-turn tasks, graders, scoring thresholds, and reference solutions in YAML or JSON.
- **Multiple target adapters:** Evaluate agents via `agent-server`, `codex`, `opencode`, `http-json`, `cli-process`, `model-direct`, or offline `fixture` replay. Codex and OpenCode are first-class CLI runtime targets (no generic wrapper) that capture native ATIF v2 trajectories, isolated workspace diffs and independent verifier/test output; see `targets/codex.example.yaml` and `targets/opencode.example.yaml`.
- **Portable evidence bundles:** Every run writes a self-contained bundle with manifests, suite snapshots, streamed `trials.jsonl`, summaries, and SHA-256 checksums. Native Nexus and Codex/OpenCode runtime captures also persist validated ATIF v2.0 event/consolidated documents with a versioned capture manifest; see [docs/trajectory-evidence.md](docs/trajectory-evidence.md), [docs/runtime-adapters.md](docs/runtime-adapters.md) and [docs/otlp-ingestion.md](docs/otlp-ingestion.md) for OTLP and non-Nexus HTTP imports.
- **Regression gating:** Compare runs against baselines and fail CI with deterministic exit codes on regressions.
- **Agent profiles & provider setup:** Apply declarative eval agent profiles and configure model providers (OpenAI, Anthropic, Google Gemini, OpenRouter, DeepSeek, OpenCode, or custom endpoints) through the CLI or headless API.
- **Headless server & managed runtime:** Inspect runs and manage profiles through the `evals serve` HTTP API (with the hosted Spectra frontend or your own client), or spin up a local managed Agent Server stack with a single command.
- **Secure server pairing:** Link a hosted Spectra workspace to a standalone evaluation server with an admin-approved one-time code, short-lived ES256 DPoP-bound tokens, local permission ceilings, renewal, revocation and key rotation — no static server key in the browser and no tunnel. See [Secure server pairing](docs/server-pairing.md).

## Example

Define an evaluation suite with a task, grader, and reference solution.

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

Validate suites offline against their reference solutions with `pnpm exec evals validate <suite>`.
Synthetic multi-session memory scenarios live under `suites/memory/multi-session-scenarios.json`; validate and grade them offline with `pnpm validate:memory`, or drive and grade managed recall through a live Agents server with `ManagedMemoryAgentDriver` / `runManagedMemoryAgentSuite` (`AgentServerTargetAdapter.runMemoryTrial` runs one trial). See [docs/memory-fixtures.md](docs/memory-fixtures.md). Explicit-memory release evidence and its gate live in `evidence/memory-release/`; see [docs/memory-release-evidence.md](docs/memory-release-evidence.md).

## Run an offline evaluation

The deterministic `fixture` target needs no model provider, network or credentials. After `pnpm build`, run the smoke suite and inspect the bundle:

```bash
pnpm exec evals run suites/smoke/smoke.yaml --target targets/fixture.yaml --out /tmp/evals-smoke --no-db
pnpm exec evals inspect /tmp/evals-smoke --failed
pnpm exec evals report /tmp/evals-smoke --format table
```

A passing run exits `0`; the bundle contains `manifest.json`, `suite.snapshot.json`, `trials.jsonl`, `trajectories/`, `summary.json`, `qualification-summary.json`, `checksums.sha256` and `commit.json`. To see failure behavior without network access, change a grader in a copy of the suite so it cannot match the reference solution: the task records `passed: false`, `evals inspect ... --failed` exits `1`, and `evals report <bundle>` reports `verdict: "failed"` with exit `1`. A completed `evals run` itself exits `0` unless a hard-gate violation occurs (or `--baseline ... --fail-on-regression` detects a regression); use `report`, `inspect --failed` or a regression plan gate for CI gating. Bundles are written under `results/` only when you omit `--out` and `--no-db`; that directory is git-ignored except for its README.

## Getting started

Requires Node.js 24+ and pnpm.

Start the headless API server from a clone:

```bash
pnpm install
pnpm build
pnpm serve
```

Or install the CLI globally and scaffold a standalone workspace:

```bash
npm i -g @kasitek/evals-cli
evals init my-evals
cd my-evals
evals serve
```

`evals serve` exposes the standalone evaluation API on `http://127.0.0.1:4320` and keeps data in the current directory. Use `--data-dir <dir>` or `EVALS_DATA_DIR` to point it elsewhere, `--port`/`--host` to bind, and `EVALS_API_TOKEN` (legacy alias `EVALS_UI_TOKEN`) to require a bearer token for SDK/CLI clients. The server is headless: it ships no browser UI, redirects or SPA fallback. Non-API paths return JSON 404. Connect the hosted Spectra frontend (or your own client) to the API, or use the CLI and REST endpoints directly. To allow browser-direct connections from a hosted origin, set `EVALS_CORS_ORIGINS` to a comma-separated allowlist.

For the hosted Spectra console, replace static server tokens with pairing:

```bash
EVALS_CORS_ORIGINS=https://spectra.example.com \
node packages/cli/dist/cli.js serve --data-dir ./spectra-workspace --port 4320

node packages/cli/dist/cli.js pairing init \
  --issuer https://spectra.example.com \
  --workspace <spectra-workspace-uuid> \
  --permissions read,run \
  --data-dir ./spectra-workspace
```

The admin command approves the exact issuer, workspace, server identity and local permission ceiling, then prints one expiring one-time code. The browser stores only non-secret pairing metadata and a non-extractable DPoP key; access and pairing tokens stay memory-only and renew silently for the signed-in Spectra account. See [Secure server pairing](docs/server-pairing.md) for the protocol, proxy support, revocation, rotation and verification.

## Agent profiles

Agent profiles are stored assets: manage them through the CLI or `evals serve` API at
`/api/agent-profiles`, import/export portable bundles (folder or zip: `manifest.json` +
`documents/`), and deploy the same stored profile to any connected server.

```bash
evals profile list
evals profile import ./my-agent.bundle.zip
evals profile export my-agent --out my-agent.bundle.zip
evals profile apply my-agent --connection <connection-id> --preflight-only
evals profile apply my-agent --connection <connection-id> --set-credential api_key=...
evals profile deployments my-agent
```

Workspace `profiles/*.json` files migrate into the store automatically. Credential slots in a
profile are declarations only — values are prompted for at deploy time, sent to the server,
and never stored in evals or included in exports. Deploys run a preflight first (server
features, tool references, credential slots, documents) and every attempt is recorded.

## Self-hosted mode

The same packages run against local SQLite/filesystem or hosted Postgres and S3-compatible storage. A Docker Compose path is included:

```bash
EVALS_API_TOKEN="$(openssl rand -hex 24)" docker compose up --build
```

The server listens on `http://127.0.0.1:4320`. Send `Authorization: Bearer $EVALS_API_TOKEN` on `/api/*` requests (or connect the hosted Spectra frontend directly to it). The Compose stack starts the headless API server, Postgres, and SeaweedFS with an S3 bucket.

Hosted adapters activate automatically:

| Variable | Effect |
|---|---|
| `EVALS_DATABASE_URL` or `DATABASE_URL` | Uses `PostgresEvalStore` with the same tables and migrations as SQLite. |
| `EVALS_S3_BUCKET` | Uses `S3ArtifactStore` for run bundles and datasets. |
| `EVALS_S3_ENDPOINT`, `EVALS_S3_REGION`, `EVALS_S3_ACCESS_KEY_ID`, `EVALS_S3_SECRET_ACCESS_KEY`, `EVALS_S3_FORCE_PATH_STYLE`, `EVALS_S3_PREFIX` | Point at AWS S3, Cloudflare R2, MinIO, or Garage. |
| `EVALS_API_TOKEN` | Requires `Authorization: Bearer <token>` on `/api/*` (health checks stay open). Preserved for standalone SDK/CLI clients; the Spectra console uses pairing instead. Legacy alias: `EVALS_UI_TOKEN`. Terminate TLS at a reverse proxy in production. |
| `EVALS_CORS_ORIGINS` | Comma-separated hosted Spectra origins allowed for paired browser-direct API calls and pairing exchange; includes `DPoP` header support. |
| `EVALS_REQUIRE_PAIRING` | `1`/`true` requires pairing or the static SDK API token on `/api/*` even before the first pairing code exists. |
| `EVALS_PUBLIC_URL` | Pinned public server URL (including any proxy base path) used for token audience and DPoP `htu` verification. |
| `EVALS_TRUST_PROXY` | `1`/`true` trusts `X-Forwarded-Proto`/`X-Forwarded-Host` for canonical server URL derivation when running behind a reverse proxy. |
| `EVALS_DATA_DIR` | Runtime data root for suites, profiles, targets, results, datasets, `.runtime/pairing` and other runtime state. |

Run `evals db import results` with the same environment to index existing bundles into Postgres. Artifacts can be listed and downloaded through `GET /api/runs/:id/artifacts` and `GET /api/runs/:id/artifact?path=...`, and datasets through `GET/POST /api/datasets` and `GET /api/datasets/:id/download`.

Or run from the CLI against a running agent server:

```bash
pnpm exec evals connect http://127.0.0.1:3100 --api-key dev-key --label "Local server"
pnpm exec evals run suites/templates/templates.yaml --connection <connection-id> --agent <agent-id> --trials 1
pnpm exec evals inspect results/<bundle> --failed
pnpm exec evals compare results/<bundle-a> results/<bundle-b>
pnpm exec evals regressions list --status open
pnpm exec evals diff results/<bundle-a> results/<bundle-b> --task <task-id>
pnpm exec evals capture --connection <connection-id> --session <session-id> --suite suites/captured/captured.yaml --id <task-id>
pnpm exec evals hygiene
pnpm exec evals db import results
pnpm exec evals baseline set results/<bundle> --label v0.1.0
pnpm exec evals baseline show
```

`evals compare` resolves run IDs or bundle paths, prints per-task transitions with confidence intervals, and persists regressions for triage. `evals confirm` re-runs regressed or borderline tasks with a higher trial count. `evals annotate` records human review labels on individual trials.

Runs persist to `.runtime/evals.db` by default and copy bundles to `results/runs/<runId>/`. Use `--no-db` for a one-off run, or `--db <path>` to choose another SQLite file.

To launch a local managed KasiTek Agents stack (requires Docker or Podman and a sibling `agents` checkout), run `pnpm exec evals runtime start`.

## Related projects

Evals can target any HTTP service, CLI process, or model, and can also connect to these projects.

| Project | Description |
|---|---|
| [KasiTek Runtime](https://github.com/Kasitek-Labs/runtime) | Lightweight TypeScript runtime for building and running AI agents. |
| [KasiTek Execution](https://github.com/Kasitek-Labs/execution) | Durable execution, scheduling, and workload management. |
| [KasiTek Agents](https://github.com/Kasitek-Labs/agents) | Self-hostable platform for deploying, managing, and operating AI agents. |

## Agent profiles, regression plans and controlled comparisons

Evals ships ten synthetic reference profiles (`profiles/ref-*.json`) and matching suites
(`suites/references/ref-*.yaml`) for controlled Agents platform-release and single-agent-change
regressions. Save a versioned regression plan, preview its matrix, run isolated jobs and decide a
Pass / Fail / Inconclusive gate with explicit, scoped baselines. No credentials are needed on the
deterministic fixture target.

```bash
pnpm build
pnpm exec evals plan create --preset quick-smoke --id plan-quick-smoke
pnpm exec evals plan validate plan-quick-smoke
pnpm exec evals plan baseline plan-quick-smoke --target targets/fixture.yaml --build-id build-A --json
# Approve each initial baseline run explicitly, then:
pnpm exec evals plan run plan-quick-smoke --target targets/fixture.yaml --build-id build-A --json
pnpm exec evals gate list --json
pnpm exec evals triage list --json
```

Use the CLI or the `/api/agent-profiles`, `/api/regression-plans`, `/api/plan-executions`,
`/api/compare` and `/api/regression-triage` endpoints for Profiles → Plans → Run → Compare →
Triage. See [Regression plans and controlled comparisons](docs/regression-plans.md)
for the full quickstart, presets, baseline scope, gate rules, API/CLI reference, CI examples and
scheduling/retention/recovery guidance.

## Product Telemetry & Privacy

Spectra includes optional, privacy-first anonymous product telemetry to measure release adoption, coarse feature usage, token/cost totals, and scrubbed error diagnostics. No ingestion endpoint is configured by default, so zero outbound requests are sent unless `KASITEK_TELEMETRY_ENDPOINT` is explicitly set.

- Disable immediately with `KASITEK_TELEMETRY=0`, `DO_NOT_TRACK=1`, or `evals telemetry off` (CI is disabled by default).
- Inspect status with `evals telemetry status` or `evals telemetry on`.
- Audit sanitized payloads locally without sending via `KASITEK_TELEMETRY_DEBUG=1`.
- Execution observability (ATIF trajectories, OTLP traces, and evaluation evidence) is completely separate.
- Full schema and opt-out precedence: [docs/product-telemetry.md](docs/product-telemetry.md).

## Documentation

- [Architecture](docs/architecture.md)
- [Contracts and schemas](docs/contracts.md)
- [Secure server pairing](docs/server-pairing.md)
- [Regression plans and controlled comparisons](docs/regression-plans.md)
- [Evaluation environments](docs/evaluation-environments.md)
- [Release and consumer updates](docs/releasing.md)
- [Run results](results/README.md)
- [Security policy](SECURITY.md)

## Contributing

Contributions are welcome. See the [contributing guide](CONTRIBUTING.md) to get started.
