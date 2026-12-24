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
- `@kasitek/evals-environments` — per-trial environment providers: `none`, `temp-dir`, `mock-http`, `mock-mcp` (stash tools by default, plus an opt-in synthetic Linear projects fixture; see [Mock MCP synthetic Linear fixture](mock-mcp-fixtures.md)).
- `@kasitek/evals-targets` — target adapters: fixture, HTTP JSON, KasiTek Server, CLI process, model direct.
- `@kasitek/evals-cli` — the `evals` binary.
- `@kasitek/evals-server` (`packages/server`) — headless HTTP API served by `evals serve`; no browser assets, redirects or SPA fallback.

## Trial lifecycle

1. Filter tasks by tag or task id.
2. Prepare an isolated environment for `(task, trial)`.
3. Execute the target adapter.
4. Snapshot environment state and side effects.
5. Tear the environment down, including on failure or cancellation.
6. Grade the execution with capability-aware deterministic graders.
7. Redact secrets.
8. Append the trial to `trials.jsonl` and the configured `EvalStore`.
9. Repeat up to the concurrency limit.
10. Write `summary.json` and `checksums.sha256`, finalize the store, and copy the bundle to the configured `ArtifactStore`.

## Local storage

`evals run` persists every run to SQLite at `.runtime/evals.db` (override with `--db` or `EVALS_DB_PATH`; disable with `--no-db`) and copies bundle files to `results/runs/<runId>/` (override the results root with `EVALS_RESULTS_DIR`). The built-in `SqliteEvalStore` uses `node:sqlite` in WAL mode, applies versioned migrations, and keeps run history append-only by `runId`.

`createEvalStore` and `createArtifactStore` switch automatically: `EVALS_DATABASE_URL`/`DATABASE_URL` selects `PostgresEvalStore`, and `EVALS_S3_BUCKET` selects `S3ArtifactStore`. Both adapters implement the same interfaces and schema as the local stores. `EVALS_API_TOKEN` (legacy `EVALS_UI_TOKEN`) protects `/api/*` in hosted deployments, and `docker-compose.yml` documents a headless API + Postgres + SeaweedFS stack.

`evals db import [resultsDir]` indexes existing v0.1.0 and v0.2.0 bundles idempotently, so old evidence directories become queryable without being rewritten. `evals baseline set <runIdOrBundle>` promotes a run to the active baseline for its `profile:<id>::suite:<id>` or `target:<id>::suite:<id>` scope; `evals baseline show` and `evals baseline history` inspect the active baseline and prior promotions.

Agent profiles are stored the same way: canonical specs (with revision + content hash) live in `eval_agent_profiles`, deployment history in `eval_agent_profile_deployments`, and knowledge-base documents in the artifact store by content hash. Workspace `profiles/*.json` files migrate into the store idempotently on server startup and on `evals profile list`; `evals profile import/export/show` move portable bundles (folder or zip: `manifest.json` + `documents/` + `checksums.sha256`) in and out. Credential slots in a profile are declarations only — values are supplied at deploy time and never stored or exported. Deploys run a preflight (reachability, identity, required server features, tool references, credential slots, document presence), substitute slot values in memory, upload knowledge-base documents from artifacts, and record the deployment; the API surfaces deployed vs. drifted state per server, and stopping a local Docker server never deletes stored profiles or their deployment history.

## Regression analysis

`analyzeRegression(baseline, candidate)` joins trials by task and produces a `RegressionReport`. Infra-error trials are excluded from pass rates so provider outages never count as agent regressions. Each task transition includes baseline and candidate rates, a percentage-point delta, a Wilson interval, and a two-sided Fisher exact p-value.

A drop is `regressed` when the result is statistically significant, or when only one trial was available. Multi-trial drops with `p >= 0.05` are `borderline`; `evals confirm` re-runs those tasks with a higher `--trials` value and marks the original regression `confirmed` or `resolved`. Security failures are reported separately as `security_regression`. The report also carries a provenance diff, comparability warnings (suite, target, model, prompt, tools, evaluator, trial-count or task-set changes), dimension deltas, and failure-bucket shifts.

Negative transitions are stored in `eval_regressions` with an `open` triage status. `evals regressions update` moves them to `confirmed`, `waived`, or `resolved`. `evals hygiene` flags flaky tasks (pass/fail oscillation within or across runs), chronically failing tasks, and saturated tasks.

## Trace diff

`evals diff <baseline> <candidate> --task <id>` normalizes both trials to ATIF-v1.8 and compares them. It reports step, tool-call, tool-error, token, latency, and cost deltas; LCS-aligns tool sequences; lists added/removed calls plus argument and observation changes; and calls out the earliest divergence.

A different tool path with no failed observation and a passing candidate is `benign_alternate_path`. A candidate that fails after the baseline passed, or an observation that moves from `ok` to `error`/`denied`, is a `behavioral_regression`. Identical trajectories report `identical`.

## Production capture

`evals capture --connection <id> --session <sessionId> --suite <path> --id <taskId>` fetches the session and its latest run from a connected agent server. It extracts user turns, canonical messages, tool calls, metrics, final output, and run status; redacts emails, phone numbers, bearer tokens, provider keys, password fields, SSNs, and Luhn-valid card numbers; and writes a validated `TaskSpec` into the target suite.

Starter graders assert the captured response with `text contains` and require the captured tools with `tool_calls must_call`. `--expect` overrides the response assertion when the production output was itself the failure. A sanitized ATIF-v1.8 reference is written to `references/<taskId>.trajectory.json` next to the suite. The API exposes the same flow through `POST /api/captures/session` and can convert a failed trial into a regression case with `POST /api/captures/trial`.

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

## Headless server and hosted frontend

`packages/server` ships `@kasitek/evals-server`, a headless Node HTTP API server. `evals serve` imports it directly, so a global `npm i -g @kasitek/evals-cli` works outside a monorepo. Packaged code lives in the server package; runtime data comes from `--data-dir`, `EVALS_DATA_DIR`, or the current directory. The server does not ship browser assets or an SPA; the hosted Spectra frontend lives in `kastek/products/spectra/web` and connects either to hosted Spectra or directly to this API. Browser-direct connections require the frontend origin in `EVALS_CORS_ORIGINS`; non-API paths return JSON 404.

On startup the server initializes the SQLite store, auto-imports bundles from `results/`, and exposes baselines, trends, hygiene, regressions, annotations, experiment runs, regression reports, ATIF trace diffs, and confirmation re-runs through `/api/*`. `GET /api/capabilities` advertises API version `1.0`, server mode, pairing protocol status and supported capabilities (`serverPairing` included). It starts CLI runs as child processes using the invoking CLI path. Clients never receive provider credentials.

Secure server pairing replaces static browser console tokens. The evaluation server keeps a local ES256 identity key and admin-approved pending codes (hashes only) in `.runtime/pairing/state.json`; `evals pairing init|status|revoke|rotate-key` manage the exact issuer, workspace, server URL and local permission ceiling. Spectra API (see `kastek/products/spectra`) verifies the live Ory session and current workspace membership/role on every pairing confirmation and access-token issuance, issues short-lived (`<= 300s`) ES256 audience/server/workspace/subject/product/permission-scoped tokens, and constrains direct requests to a non-extractable browser DPoP key per RFC 9449 (`htm`, `htu`, `iat`, `jti`, `ath` with persisted replay guards). The evaluation server independently pins the issuer/JWKS and server identity, verifies every DPoP proof and token claim against its local pairing record, intersects permissions with the admin ceiling, and enforces individual identity on protected `/api/*` routes. Static `EVALS_API_TOKEN` remains for SDK/CLI clients; pairing endpoints and the full contract are documented in [`docs/server-pairing.md`](server-pairing.md).

`evals init [dir]` scaffolds `suites/`, `profiles/`, `targets/`, `results/`, `datasets/`, and `.runtime/` with a starter smoke suite and fixture target.

Pre-made tasks are a normal suite in `suites/templates/templates.yaml`, so they run without copies. `POST /api/tasks/import` accepts `.yaml`, `.yml`, or `.json` task and suite files, validates them with the same `validateSuite` used by the CLI, and writes them to `suites/imported/`. `GET /api/tasks` flattens each suite into task rows and marks them as template, imported, or suite tasks. Manual tasks are written to `suites/tasks/`.

`POST /api/tasks` accepts a full TaskSpec and validates it with the same `validateSuite` used by the CLI before writing YAML, including turn actions, approval directives, arbitrary grader variants, and full reference solutions.

## Agent connections and profiles

A client of the headless API connects to an agent server and evaluates an agent from that server.

- `AgentServerClient` talks to `/health`, `/v1/auth/me`, `/v1/agents`, `/v1/sessions`, tools, and knowledge bases.
- Connections and credentials live in `.runtime/connections.json` (ignored by git, mode 0600) and are never written to Run Bundles.
- Browser auth uses OAuth 2.0 Authorization Code + PKCE with a loopback callback. The agent server issues a scoped eval API key after the user signs in and approves the client.
- An Agent Profile is a JSON document describing an eval agent: instructions, model, tools, knowledge bases, retrieval/citation settings, and metadata. Applying a profile is idempotent: it ensures tools and knowledge, uploads fixture documents, waits for indexing, creates or versions the agent, and deploys it.
- The run request accepts a connection ID and agent ID. The harness builds an in-memory `agent-server` target and records the connection, tenant, agent version, deployment, model, and profile hash in the run manifest. `deploymentId` is pinned when available.
- The managed runtime provider starts a local agent-server Compose stack with a random eval API key and tenant. It runs Postgres, the API, the worker, and the knowledge worker. The resulting runtime is used through the same connection and agent-selection flow.

Target YAML files remain the advanced CI/automation interface. They are no longer required for standalone evaluation.

## Non-goals

- Hosted multi-tenant control plane
- Sandbox provisioning
- LLM-as-judge is opt-in only through an injected host-authorized rubric judge (`gradeTrialWithJudge`, embeddable engine or `evals judge calibrate`). The standalone CLI runner does not wire a judge provider, so required `llm_rubric` graders fail capability admission there.
