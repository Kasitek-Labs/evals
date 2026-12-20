# Evaluation environments

Evaluation environments are versioned, portable definitions for the runtime an agent runs in when a
regression plan is executed. They keep the portable contract separate from host-local bindings:
definitions and plans contain ids and approved references only, never credentials, secret values or
executable shell text.

> **Current scope:** the schema, revisioned persistence, workspace connections and vault lifecycle,
> host capability resolution and offline plan preview are implemented. Preview performs zero
> provisioning, deployments or model calls. Runtime allocation/teardown and automated Nexus runs are
> implemented in the next phase and are not triggered by preview commands.

## Lifecycles

| Lifecycle | Meaning | Required fields |
|---|---|---|
| `connected` | Invoke an existing, authorised agent through its supported interface. No provisioning or reset. | `connectionRef`; `reset` may be omitted or `{ mode: "none" }`. |
| `ephemeral` | Allocate an isolated runtime per evaluation and destroy it. | `runtimeRef` and immutable `runtimeDigest`; no `connectionRef`. |
| `persistent` | Reuse an explicitly registered evaluation-only server. | `testOnly: true`, `reset: { mode: "verified-reset" }`, plus `runtimeRef` with `runtimeDigest` or `connectionRef`. |

A legacy plan target or connection is never converted into an allocation request. A connected
environment requires `plan.target.connectionId` to match its `connectionRef`; an ephemeral or
persistent environment conflicts with a plan target that still selects a connection. Selecting both a
connection and a target path is blocked as ambiguous.

## Definition schema (`schemaVersion: "1.0"`)

```json
{
  "schemaVersion": "1.0",
  "id": "env-dispatch-eval",
  "name": "Dispatch evaluation runtime",
  "workspaceId": "local",
  "lifecycle": "ephemeral",
  "adapter": {
    "id": "nexus-agent-server",
    "capabilities": ["streaming", "tool-calls"]
  },
  "runtimeRef": "ghcr.io/kasitek/evals-runtime:agent",
  "runtimeDigest": "sha256:1111111111111111",
  "reset": { "mode": "fresh" },
  "retention": { "mode": "destroy-on-completion" },
  "resourceLimits": {
    "cpu": 1,
    "memoryMb": 512,
    "diskMb": 1024,
    "pids": 128,
    "timeoutSeconds": 300,
    "maxCostUsd": 5
  },
  "policy": {
    "network": "approved-only",
    "allowedDestinations": ["api.example.test"],
    "isolation": "container",
    "tools": [
      {
        "name": "crm",
        "mode": "real",
        "required": true,
        "connectionRef": "conn-crm-test",
        "allowedTools": ["lookup"],
        "effect": "read"
      }
    ]
  },
  "tags": ["nightly"],
  "metadata": { "owner": "evals" }
}
```

The definition parser rejects unknown fields, credential/executable field names (`apiKey`, `token`,
`secret`, `password`, `command`, `shell`, `env`, `environment`, …) at any depth, inline URL
credentials, private-key blocks and common token formats. Fields are limited to an explicit allowlist.
`metadata` may contain JSON values that pass these checks; do not use it to store credentials.

Immutable revisions are stored by `EvalStore` (SQLite or PostgreSQL) keyed by
`(environmentId, revision)`. Saving identical content is a no-op; changed content or status creates a
new revision. `draft` revisions are not launchable; `archived` environments block previews and
launches and older revisions cannot be revived under the same id. Workspace ownership is enforced:
an id cannot be taken over by another workspace, and previews block cross-workspace references.

## Tool policy is separate from lifecycle

`policy.tools` chooses how each tool/logical binding behaves on every run. The saved selection is
always reported in the preview; Evals never silently substitutes mocks, test accounts or live
services.

| Mode | Requirements and checks |
|---|---|
| `real` | Must declare `connectionRef`; the selected runner must approve that test connection. `write`/`irreversible` effects require `approvedForTest: true`. |
| `disabled` | Tool remains off. Blocked if the profile requires it or `required: true`. |
| `mock` | Optional non-secret `fixtureRef`; reported as mock, never swapped to real. |
| `simulation` | Local simulation mode; no real connection. |
| `replay` | Must declare `fixtureRef`. |

A tool listed in a profile's `requires.toolRefs` that has no explicit policy entry is blocked with
`required_tool_unbound` and reported as effective `disabled`. `allowedTools` restricts the real
operations to a least-privilege allowlist.

## Host bindings and capabilities

Host-specific configuration is local to the machine running preview/execution and is loaded from:

- `.runtime/host-capabilities.json` (override with `EVALS_HOST_CAPABILITIES_FILE`)
- `.runtime/host-bindings.json` (override with `EVALS_HOST_BINDINGS_FILE`)

Example capability file:

```json
{
  "capabilities": [
    {
      "runnerId": "runner-local",
      "placement": "local",
      "workspaceId": "local",
      "lifecycles": ["connected", "ephemeral", "persistent"],
      "adapters": ["nexus-agent-server"],
      "capabilities": ["streaming", "tool-calls"],
      "available": true,
      "resetModes": ["none", "fresh", "verified-reset"],
      "approvedImages": ["sha256:1111111111111111"],
      "approvedRuntimeRefs": ["ghcr.io/kasitek/evals-runtime:agent"],
      "approvedConnections": ["conn-crm-test"],
      "availableSecretRefs": ["vault:test-api-key"],
      "maxConcurrency": 4,
      "estimatedCostPerExecutionUsd": 0.02
    }
  ]
}
```

Example host binding file:

```json
{
  "bindings": [
    {
      "schemaVersion": "1.0",
      "environmentId": "env-dispatch-eval",
      "environmentRevision": 1,
      "runnerId": "runner-local",
      "adapter": "nexus-agent-server",
      "imageDigest": "sha256:1111111111111111",
      "secretRefs": ["vault:test-api-key"],
      "approved": true
    }
  ]
}
```

Bindings store secret **references** only (names/URIs such as `vault:...` or `env:...`); inline
secret values and credential fields are rejected. The runner must report every referenced name in
`availableSecretRefs`. Missing or malformed host files fail closed as missing capabilities/bindings.

## Plan reference and offline preview

A regression plan may optionally reference an environment; legacy plans omit the field and keep
byte-identical normalized content and hashes.

```json
{
  "environment": {
    "id": "env-dispatch-eval",
    "revision": 1,
    "runnerId": "runner-local"
  }
}
```

`revision` defaults to latest when omitted; pinning is recommended for reproducible previews.
`runnerId` pins the runner explicitly. If no runner is pinned, exactly one compatible declared runner
must exist; multiple candidates are blocked as ambiguous and unavailable runners are never substituted
with another runner. The chosen runner, adapter, runtime digest, lifecycle, retention, resource
limits, comparison pins and effective tool mode are captured in `PlanPreview.environment` with
`provisioning: false`.

Preview blockers include:

- Missing/stale/archived/draft environments and cross-workspace references
- Missing host capabilities, unknown runners, unavailable private runners and ambiguous runners
- Unsupported lifecycle, incompatible or missing adapter capabilities, unsupported reset modes
- Unapproved image digests, runtime references and connections
- Missing secret references, unapproved or mismatched host bindings, runtime pin mismatches
- Connected target mismatches, ambiguous targets and target/environment conflicts
- Missing or identical comparison builds, missing build pins, baseline profile pin problems
- Tool connection/effect/fixture/required-binding blockers
- Environment or plan cost budgets exceeded (using declared cost-per-execution estimates)

Blockers are returned in `missingSetup` and `preview.ok` is false; launches fail with
`PLAN_NOT_READY` and the same blocker list. Successful launches record the resolved environment
snapshot on `PlanExecutionRecord.environment` (never secret values).

## Workspace connections and vault

Workspace connections are standalone, workspace-scoped records for the external services an
environment or profile may use: `agent-server`, `model-provider`, `web-search`, `mcp` and `tool`.
Portable definitions and plans reference connection ids only. Connection records hold metadata plus an
encrypted secret in the `EvalStore` vault (`EVALS_SECRETS_KEY`); API/CLI reads return only a masked
secret and `hasSecret`/`secretVersion`/`secretRef`. Inline URLs with credentials, token-like metadata
fields, private keys and shell text are rejected.

Supported kinds:

| Kind | Non-mutating probe |
|---|---|
| `agent-server` | `GET /health`, `GET /v1/auth/me`, `GET /v1/agents`; verifies tenant, principal/account and granted scopes. |
| `model-provider` | `GET <destination>/models`; records model count without invocations. |
| `web-search` | Read-only single query (`GET <destination>/res/v1/web/search?q=Kasitek&count=1` for Brave-compatible endpoints). |
| `mcp` | JSON-RPC `tools/list` only; pins the tool schema digest and verifies `allowedTools` exist. |
| `tool` | Requires an injected read-only probe during tests; otherwise verification fails closed. |

Probes are strictly read-only (`GET` or MCP `tools/list`), redact all credentials and auth headers, and
record checks, observed metadata (tenant, account, server version, destination, scopes, tools, model
count, schema digest) and a config fingerprint. Only a connection whose latest probe passed and
matches the current configuration fingerprint is considered verified for execution.

Lifecycle operations are audited and permission-separated:

- `create` (`save`), `update`, `secret rotate`, `reauthorize` (refresh scopes/expiry/secret),
  `test`, `revoke`, `delete` require the connection owner or `manage` permission.
- `use` permission allows execution/test resolution but not mutation.
- Workspace isolation is enforced on every operation; cross-workspace access is denied and audited.
- Access denials and attempts to delete a connection still referenced by a profile, environment or plan
  are recorded in `eval_workspace_connection_audits`. Deletion requires an explicit `--force`.
- Revoking clears the encrypted secret and marks the connection `revoked`; rotation and reauthorization
  increment `secretVersion`, `revision`, `rotatedAt` and the audit trail. Expired connections fail
  closed at execution resolution.

Environment policies bind logical requirements to connections via `policy.connections` and/or local
host bindings via `connectionMappings`. Previews resolve every referenced connection offline and fail
closed with `connection_*` blockers for missing, unbound, revoked, expired, unhealthy, unverified,
cross-workspace, unapproved, kind-mismatched, scope-mismatched, tool-mismatched, destination-restricted
or write-effect-unapproved connections. Resolved connection metadata appears in
`PlanPreview.environment.connections` without secrets.

Profiles may declare logical connection requirements with `requires.connections` and optional
`requires.connectionBindings`; these are preserved through stored profile drafts and portable bundles.

### CLI and API

```bash
evals workspace-connection save conn.json --workspace local --actor owner --json
evals workspace-connection list --workspace local [--all] [--kind tool] --json
evals workspace-connection show conn-crm-test --json
evals workspace-connection update conn-crm-test patch.json --json
evals workspace-connection rotate conn-crm-test --secret-file ./secret.txt --json
evals workspace-connection reauthorize conn-crm-test reauth.json --secret-file ./secret.txt --json
evals workspace-connection test conn-crm-test --allowed-destination api.example.test --json
evals workspace-connection revoke conn-crm-test --reason "retired" --json
evals workspace-connection dependencies conn-crm-test --json
evals workspace-connection audit [conn-crm-test] --json
evals workspace-connection delete conn-crm-test [--force] --json
```

Headless routes: `GET/POST /api/workspace-connections`,
`GET/PUT/PATCH/DELETE /api/workspace-connections/:id`,
`POST /api/workspace-connections/:id/{rotate,reauthorize,revoke,test}`,
`GET /api/workspace-connections/:id/{audit,dependencies}` and
`GET /api/workspace-connections/audit`. Permission overrides are passed as `permissions: ["manage"]`
or `["use"]`; defaults follow the connection owner or `EVALS_ACTOR`/`--actor`.

## CLI

```bash
# Save and list versions (draft/publication status and optimistic concurrency are explicit).
evals environment save env.json --workspace local --status published --json
evals environment list --workspace local --json
evals environment list --include-archived --json
evals environment show env-dispatch-eval --revision 1 --json
evals environment revisions env-dispatch-eval --json

# Offline preflight: no provisioning, deployments or model calls.
evals environment preflight env-dispatch-eval --json
evals environment preflight env-dispatch-eval --plan my-plan --json
evals plan preview my-plan --json
evals plan validate my-plan --json

# Archive (keeps history; future previews/launches are blocked).
evals environment archive env-dispatch-eval --actor local-owner --reason "retired" --json
```

`plan preview`, `plan validate`, `plan baseline`, `plan run`, `plan resume` and `plan rerun` load host
capabilities/bindings automatically, so an environment-backed plan resolves against the same host
configuration.

## Headless API

- `GET /api/environments?workspaceId=...&includeArchived=true`
- `POST /api/environments` with `{ definition, workspaceId?, actor?, note?, status?, expectedRevision? }`
- `PUT /api/environments/:id` (or `PATCH`) to create a new revision with optional `expectedRevision`
- `GET /api/environments/:id?revision=N&workspaceId=...`
- `GET /api/environments/:id/revisions`
- `POST /api/environments/:id/archive` with `{ actor?, reason? }`
- `POST /api/environments/preflight` with `{ id, revision?, planId? }` or
  `POST /api/environments/:id/preflight`
- `POST /api/regression-plans/preview` returns the plan preview with `environment` when referenced

Existing plan/profile/suite/run APIs and CLI behavior are unchanged when a plan has no environment.
