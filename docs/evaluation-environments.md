# Evaluation environments

Evaluation environments are versioned, portable definitions for the runtime an agent runs in when a
regression plan is executed. They keep the portable contract separate from host-local bindings:
definitions and plans contain ids and approved references only, never credentials, secret values or
executable shell text.

> **Current scope:** the evals side implements all four phases: versioned definitions and revisions,
> workspace connections and vault lifecycle, offline preview, host lifecycle (capability discovery,
> leases, fencing, cleanup verification, reconciliation and quarantine), local Docker/Podman
> execution, read-only connected verification, persistent-server verified reset, environment-backed
> regression plan orchestration, the common runtime adapter contract (Codex, OpenCode, HTTP/Agno and
> Nexus), and the versioned hosted/private host protocol interface. Preview performs zero
> provisioning, deployments or model calls. Hosted Spectra UI/workflows live in `kastek` #119 and
> consume this interface. Real external integrations, live runtime smokes and real container
> rehearsals are opt-in and remain unverified until run on hosts with the required images, engines
> and test accounts; see [Limits and unverified items](#limits-and-unverified-items).

## Cloud sandboxes

`DaytonaSandboxHostAdapter` (in `@kasitek/evals-core` / re-exported through `@kasitek/evals-host`) provisions ephemeral Daytona sandboxes behind the same host-adapter contract. It creates a sandbox through the current `/sandbox` API with the environment's network policy (`networkBlockAll` for `none`, `domainAllowList` for `approved-only`), auto-delete timeouts, omits resource sizing when a snapshot is pinned (Daytona rejects both together), syncs workspace files through the toolbox `/files/upload-v2` endpoint, executes bounded commands through `/process/execute` using the sandbox's `toolboxProxyUrl` when returned, and verifies sandbox destruction (`DELETE /sandbox/{id}` then a 404 or destroyed state) before reporting cleanup complete. Failed destroy verification fails closed so the host manager quarantines the lease.

Configure it explicitly through `createBuiltInEnvironmentHostAdapters({ daytona: { apiKey, ... } })` / `createBuiltInEnvironmentHostManager`, or with host environment variables `DAYTONA_API_KEY`, `DAYTONA_API_URL`, `DAYTONA_TOOLBOX_URL`, `DAYTONA_SNAPSHOT` and `DAYTONA_ORGANIZATION_ID`. Managed ephemeral capabilities are wired to the Daytona adapter rather than the local container adapter; Spectra's ephemeral runner selects it for the pinned runner id when the host capability placement is `managed`.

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
      "postgresImage": "pgvector/pgvector:pg16",
      "postgresImageDigest": "sha256:2222222222222222",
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
      "credentialRefs": { "crm-api-key": "vault:test-api-key" },
      "providerConnectionRef": "conn-provider-test",
      "approved": true
    }
  ]
}
```

Bindings store secret **references** only (names/URIs such as `vault:...` or `env:...`); inline
secret values and credential fields are rejected. The runner must report every referenced name in
`availableSecretRefs`. Missing or malformed host files fail closed as missing capabilities/bindings.
Optional host-local binding fields map profile credential slots (`credentialRefs`), select the
approved model-provider connection configured on fresh runtimes (`providerConnectionRef`), select an
existing agent (`agentId`) for connected mode, or identify an explicitly registered evaluation-only
server (`persistentServerId`). None of these fields may contain secret values.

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
- Controlled comparison attempted on a connected environment
  (`connected_controlled_comparison_unverified`, a blocker because build pins and per-arm isolation
  cannot be proven on an existing agent)
- Provider connection missing, cross-workspace, wrong kind, revoked, expired, unhealthy or untested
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

## Host lifecycle, leases and reconciliation

Execution uses a host-side lifecycle manager that is deliberately outside the portable engine import
graph. `EnvironmentHostManager` implements:

1. **Capability discovery** — `discover()` reports runner id, placement, lifecycles, adapters,
   capabilities, reset modes, approved image digests/runtime refs, approved connections, available
   secret references, concurrency and cost estimates. Requested combinations are resolved before
   scheduling; ambiguous or unavailable runners are never substituted.
2. **Reservation** — `reserve()` persists a lease (`reserved`) with workspace, environment revision,
   execution, job, arm, attempt, owner, epoch, TTL, scope id, provider and cleanup status. Repeated
   reserve calls for the same active scope/job/arm/attempt return the existing lease.
3. **Prepare and readiness** — `prepare()` is idempotent per lease and moves it through `preparing` to
   `ready` only after adapter readiness/identity verification and expected build digest/id checks.
   Partial startup failures clean up owned resources or quarantine them if cleanup cannot be verified.
4. **Invocation fencing** — `invoke()` requires the current owner/epoch, marks the lease `invoking`,
   runs the adapter invocation and re-checks fencing before committing `evidence`. Stale workers whose
   lease was reassigned or cancelled are rejected (`ENVIRONMENT_LEASE_FENCED`).
5. **Evidence and release** — `snapshotEvidence()` collects adapter evidence and sanitizes credential
   fields. `release()` snapshots redacted evidence before teardown, cleans only owned resources, and
   records `cleaned` only after cleanup verification. Cleanup failures mark the lease failed,
   quarantine the scope/provider resource and block release eligibility.
6. **Reconciliation** — `reconcile()` cleans expired/abandoned/failed leases, quarantines cleanup
   failures and reports remaining leaked resources. `inventory()` lists active/total leases, all
   resources, leaked resources and active quarantines.
7. **Quarantine and retry** — active quarantines block new reservations for the affected provider
   resource/scope. `retryCleanup()` re-runs verified cleanup and marks the quarantine released only
   after cleanup succeeds; failed retries stay quarantined. Persistent-server quarantine retry uses
   the matching host-local persistent server configuration and fails closed without one.

Lease owner, epoch, heartbeat, expiry, attempt, provider, resource ids and cleanup status are persisted
in `eval_environment_leases` (SQLite schema v9 and the matching Postgres migration). Quarantines live
in `eval_environment_quarantines` and external effect receipts in `eval_external_operation_receipts`.
Workspace ownership is enforced on every lease read/cancel/retry/release step. Activity is bounded by
runner `maxConcurrency`; expired leases are reassigned with a new epoch so old owners cannot write.

Host credentials are never persisted on leases. `resolveLeaseCredentials()` is restricted to the
current owner/epoch; adapters keep generated credentials in host-side memory only. Evidence snapshots,
job attempts, execution records and portable definitions never contain credential values.

### Local Docker/Podman adapter

`LocalContainerHostAdapter` provisions ephemeral Nexus runtimes around the container CLI. It defaults
to `podman`; set `EVALS_CONTAINER_COMMAND` to select `docker` or `podman`. The child process inherits
only `PATH`/`HOME` plus an explicit allowlist (`DOCKER_HOST`, `CONTAINER_HOST`, `XDG_RUNTIME_DIR`,
`TMPDIR`), never the developer's full environment. Provisioned runtimes may receive only the
allowlisted non-secret runtime settings from `EVALS_CONTAINER_RUNTIME_ENV`
(`MODEL_MODE`, `KNOWLEDGE_EMBEDDING_PROVIDER`, `KNOWLEDGE_EMBEDDING_MODEL`,
`PROVIDER_ALLOW_LOCAL_ENDPOINTS`, `NEXUS_EVALUATION_TEST_CAPABILITIES`, `NEXUS_BUILD_ID`,
`NEXUS_SERVER_VERSION`); malformed JSON, unknown keys, newlines, oversized values and secret-looking
values fail closed before provisioning. The server-side host manager and CLI use the same validated
environment.

- Runtime artifacts must be immutable: `runtimeRef` plus a `sha256:` `runtimeDigest` listed in
  `approvedImages` (and `runtimeRef` listed in `approvedRuntimeRefs` when configured). A plan arm's
  build `imageDigest` overrides the effective environment digest for that arm after preview
  resolution. Missing, malformed, unapproved or mismatched digests fail closed before provisioning.
- Postgres is digest-pinned too: host capabilities declare `postgresImageDigest` (required for local
  ephemeral execution) and optionally `postgresImage` (default `postgres:16-alpine`). A missing or
  mismatched digest fails closed.
- Each derived scope gets its own network (`evals-net-<slug>`), three volumes (Postgres, files,
  knowledge), Postgres container/database and runtime container, all labeled with the lease and owned
  scope. Ports publish to `127.0.0.1` only. Containers use resource limits (`--cpus`, `--memory`,
  `--pids-limit`), `--read-only` + tmpfs for the runtime, `--cap-drop ALL`,
  `--security-opt no-new-privileges`, closed registration and scoped runtime credentials.
- Build identity is observed, never echoed: the adapter inspects the local image digest before
  provisioning, inspects the running container/build identity, passes `NEXUS_BUILD_DIGEST` and records
  the inspected digest in readiness and evidence. Readiness checks only accept loopback endpoints and
  verify `GET /health` and `GET /ready`, matching observed build digest/id against the requested pins
  before invocation. A missing, mismatched or uninspectable digest fails closed. Nexus reports its
  configured build identity (`NEXUS_BUILD_ID`, `NEXUS_BUILD_DIGEST`, `NEXUS_SERVER_VERSION`) from
  `/ready` and `/v1/eval/v1/capabilities`.
- Development-only local source builds (`localSourceBuild` adapter option) build an image, inspect
  its actual digest, record it in `identity.buildDigest`/evidence `localBuiltDigest`, and still require
  that digest to be explicitly allowed (`approvedImages` or `allowUnapprovedLocalBuild` / 
  `EVALS_ALLOW_UNAPPROVED_LOCAL_BUILD=true`). Production paths use approved digest-pinned artifacts.
- Cleanup removes only `owned` resources for that lease and then runs label-scoped verification over
  containers, networks and volumes. Lingering resources or a failed verification command mark cleanup
  failed, keep host credentials until a later verified retry and quarantine the lease; unrelated
  workloads are never listed for deletion or removed.

### Connected mode

`ConnectedEnvironmentHostAdapter` is read-only. It requires the connection to be approved on the
runner and an explicit selected `agentId` (host binding `agentId`), verifies workspace connection
health/test state and configuration fingerprint, and checks `/health`, `/v1/auth/me` and the selected
agent through read-only `GET` calls. It never deploys profiles, changes configuration, resets servers,
deletes customer data or writes business records. Connected leases own no resources
(`cleanupStatus: "not_owned"`), resolve the scoped invocation credential host-side, and disclose
unverifiable conditions.

Because build pins and per-arm isolation cannot be proven on an existing agent, connected
environments cannot produce controlled plan comparisons. Offline preview blocks them with
`connected_controlled_comparison_unverified`; execution also rejects them before starting any arm
(`CONNECTED_AGENT_CHANGE_UNSUPPORTED`, `CONNECTED_CONTROLLED_COMPARISON_UNSUPPORTED`). Connected
evidence records `mutationsPerformed: 0`, `profileDeployments: 0`, `resetsPerformed: 0` and
`controlledComparisonEligible: false`.

### Persistent evaluation servers

Persistent environments require `testOnly: true`, `reset: { mode: "verified-reset" }` and a runtime or
connection reference. A host-local `PersistentServerManager` registers explicitly test-only servers
with a `PersistentServerDriver`; the standalone CLI and headless API load concrete Nexus registrations
from host-local configuration and fail closed (`PERSISTENT_NOT_REGISTERED` /
`PERSISTENT_DRIVER_REQUIRED`) when no matching server is configured.

Configuration is host-local and never stored in portable plans or environment definitions:

- `.runtime/persistent-servers.json` (override with `EVALS_PERSISTENT_SERVERS_FILE`), or inline JSON
  in `EVALS_PERSISTENT_SERVERS` when the file is absent.
- Document shape: an array or `{ "schemaVersion": "1.0", "servers": [...] }`. Unknown fields and raw
  secrets are rejected.
- Required per server: `serverId`, `baseUrl` (no embedded credentials), `credentialRef` as
  `env:NAME` or `connection:ID` for the admin test-scope key, `connectionRef` or `runtimeRef`
  (+ `runtimeDigest`), `testOnly: true`, `resetMode: "verified-reset"` and `expectedBuildDigest`
  (`sha256:<64 hex>`). Optional: `agentId`, `tenantId`, `expectedServerVersion`, `capabilities`
  (defaults to `seed`, `reset`, `verify-empty`; also supports `verified-reset`, `build-identity`) and
  `seed` (JSON object).
- The concrete `NexusPersistentDriver` requires the server's versioned test capability
  (`NEXUS_EVALUATION_TEST_CAPABILITIES=true` on the Nexus server) and verifies observed server
  version and build digest from `/ready`, `/v1/eval/v1/capabilities`, seed and reset responses before
  use. It proves empty state before every seed/reset, resets tenant-scoped evaluation state after
  each trial with a read-back empty-state proof, and fails closed on identity or reset mismatch.
- Nexus test-scope state is tenant-wide, so concrete configuration rejects `isolatedNamespaces: true`
  and `maxConcurrentLeases > 1` with `PERSISTENT_ISOLATION_UNVERIFIED`. Leases are exclusive; the
  generic `PersistentServerManager` still supports isolated namespaces for drivers that prove them.
- Registration requires the declared capabilities, an explicit connection/runtime reference and an
  active-quarantine check. Before each trial the driver verifies empty state, then seeds test data,
  invokes, and resets after the trial. A dirty pre-state, failed reset or missing capability creates
  an active quarantine and fails the lease; release eligibility stays blocked (`isReleaseEligible`)
  until a verified `retryReset()` clears the quarantine. CLI and API quarantine retry re-registers
  the matching configured server with `allowQuarantined: true`, performs the verified reset and
  releases the quarantine only on a successful empty-state proof. Host target resolution supplies
  connection credentials host-side without persisting them; credentials remain in host memory and
  redacted command/API outputs never include resolved values.

The Nexus test routes are versioned under `/v1/eval/v1/capabilities` and
`/v1/eval/v1/scopes/:scopeId/{state,seed,reset}` and exist only when
`NEXUS_EVALUATION_TEST_CAPABILITIES=true`; the reset route is admin-only, refuses active runs,
deletes tenant-scoped evaluation rows in FK-safe order and preserves tenants, principals, API keys,
sessions, audit records, default project/environment and the migration ledger. The migration is
`0068_evaluation_scope_state.sql`.

## Scoped state, test accounts and external effects

`deriveEnvironmentScope()` derives a stable scope id and namespace from workspace, environment
revision, execution, arm, profile, suite, case and repetition. Child tasks derive a nested child scope
that inherits identity labels but not state. `ScopedStateStore` proves trial isolation (including
cross-trial memory/namespace denial). A new execution id gives a rerun fresh state; a resumed attempt
can reuse its scope only when the existing lease/attempt is safe.

`TestAccountBindingManager` resolves approved, tested workspace connections for a scope with
allowlisted tools/scopes, redacted receipts and host-only secret values. Write/irreversible bindings
require explicit `approvedForTest`; tool/MCP connections must restrict allowed tools. Verification
re-runs non-mutating probes and detects tool schema drift; cleanup returns a redacted receipt and marks
run-owned bindings cleaned or failed.

`ExternalOperationTracker` persists an intent receipt before an external write, deduplicates by
idempotency key, verifies committed effects before retrying, enforces call/cost limits, blocks
unapproved irreversible destinations and production/protected tenants, cleans up with a separate
cleanup identity, reconciles pending receipts, quarantines dirty accounts and releases the quarantine
only after a verified cleanup retry. `HttpExternalServiceAdapter`
(`packages/core/src/external-operations.ts`) executes these create/find/cleanup calls as real HTTP
requests against explicitly configured operation endpoints on approved destination hosts, with
separate host-resolved run and cleanup identities, bounded timeouts, redacted errors and no
persisted response headers or credentials. It is wired into environment execution through
`externalOperations` (`adapterFor`, optional `seed`, `limits`, `accountId`, `provider`,
`onQuarantine`): seeding and cleanup receipts are recorded as redacted `externalOperations` evidence
and cleanup failure quarantines the account and fails the arm. Host-local service configuration is
loaded by the CLI/headless plan execution path from `.runtime/external-services.json` (override
`EVALS_EXTERNAL_SERVICES_FILE`) or inline `EVALS_EXTERNAL_SERVICES`; each service explicitly lists
its allowed `environmentIds` (and optional `profileIds`), approved `allowedDestinations`, operation
endpoint mapping, run/cleanup auth header + host-local secret references (`env:`/`connection:`),
optional seed operations and call/cost limits. Unknown fields, raw secrets, credential headers and
ambiguous matches fail closed. Tests use a loopback HTTP service stand-in for the external API; live
integrations still require real approved test accounts.

## Environment-backed regression plans

An environment-backed plan executes fresh paired arms per matrix job through
`runEnvironmentPlanJob`:

- The **baseline arm** runs first in its own derived scope/lease, using the pinned baseline build
  (platform-release) or pinned `baselineProfileRevision` (agent-change).
- The **candidate arm** runs next in a separate scope/lease with the candidate build/profile revision.
  Both arms deploy the published profile revision into their own authorized scope, resolve host-only
  credentials/provider configuration, capture redacted deployment/evidence receipts, and clean up
  independently.
- Job results persist both arm records (`environmentExecutions`) with arm, scope, lease, provider,
  phase, cleanup status/reset status, observed identity, endpoint, deployment receipt and redacted
  evidence. The fresh baseline run id is linked to the job and used by the gate before evaluation;
  candidate and baseline results go through the existing manifests, comparison and gate rules.
- Any arm failure, cleanup failure or missing evidence fails the job closed (never a passing release).
  Cancellation, error messages, evidence and logs redact resolved secret values.
- Because the paired baseline is fresh, `evals plan baseline` is rejected for environment-backed
  plans (exit 2); `evals plan run` exits `0` pass, `1` behavioral failure, `3` inconclusive/blocked.
  Active approved baselines are never promoted automatically.

See [Regression plans](regression-plans.md#evaluation-environments) for the plan/evidence contract.

## Runtime adapter contract (Codex, OpenCode, HTTP/Agno, Nexus)

`packages/contracts/src/environment-host.ts` defines the versioned adapter contract (`1.0`):
capabilities, immutable version resolution, workspace setup, invocation, cancellation, evidence
collection and cleanup. Framework-specific configuration stays inside adapters; the portable engine
and grading use the same normalized `TrialExecution` and redacted `RuntimeEvidence` semantics.

`packages/targets/src/runtime-adapters.ts` implements:

- **`CodexRuntimeAdapter` and `OpenCodeRuntimeAdapter`** — run the CLI in an isolated task workspace
  with pinned CLI versions, clean seeded files, minimal environment (`HOME`/`TMPDIR` set to the
  workspace, no inherited developer env), redacted stdout/transcript parsing, tool-call/approval/test
  results, filesystem diffs, cancellation and workspace cleanup. `approved-only` network mode fails
  closed because these CLI adapters cannot enforce destination allowlists; use a host/container
  network policy for that.
- **`HttpAgentRuntimeAdapter`** (`http-json` or `agno`) — an independent HTTP agent adapter that needs
  no Nexus installation or container. It verifies readiness/version, restricts approved destinations,
  sends the versioned invocation payload (`protocolVersion`, `scopeId`, `taskId`, turns, cwd, network),
  redacts outputs/tool calls, enforces timeout/cost limits, supports cancellation and marks unavailable
  observations explicitly.
- **`AgnoAgentOSClient` and `AgnoAgentOSTargetAdapter`** (`packages/targets/src/agno-agentos.ts`) —
  deploy and execute stored Agno AgentOS components through the real API: health, `/components`
  create/config-version/PATCH flows with idempotent published configs, and multipart
  `POST /agents/{id}/runs` requests (`message`, `stream=false`, `session_id`). Responses map final
  content, transcript messages, tool calls with args/results, reported token/cost metrics, external
  run/session ids and redacted errors. Spectra's Agno ephemeral environment runner uses this client to
  deploy a pinned Agno profile and execute trials; workspace-resolved provider credentials and the
  short-lived per-trial OTLP scope token are passed only as host-local lease runtime env (never stored
  in definitions, leases or evidence). Connected/persistent Agno server execution still fails closed
  until a server-side reset capability exists.
- **`NexusAgentServerRuntimeAdapter`** — wraps the existing agent-server target adapter with isolated
  workspace and evidence semantics.

`assertAdapterCapabilities()` rejects unsupported requirements before launch, and
`runRuntimeAdapterConformance()` exercises contract version, version resolution, capabilities,
workspace setup, invocation, cancellation and cleanup. Resource limits are passed to adapters and
enforced by host/container policies; unsupported combinations fail closed rather than running with
weaker isolation. Arbitrary customer code belongs on explicitly authorized private/local execution,
not shared managed workers.

## Hosted and private Spectra host protocol

The versioned host interface consumed by hosted Spectra (#119) lives in
`packages/contracts/src/environment-host.ts`, `packages/core/src/hosted-host-protocol.ts` and the
environment-host API routes. Protocol version `1.0` defines host hello (placement, capabilities,
quotas), lease request/status/cancel/renew, quota updates, secret-reference resolution and audit
events over an `EnvironmentHostTransport`.

- `HostProtocolEndpoint` (host side) validates protocol version, workspace ownership, environment
  revision, quotas, lease fencing and environment capability; it reserves/prepares through the host
  manager, returns redacted leases/evidence, emits audit events and resolves only `secretRef` names
  through a host-local callback. Raw bearer/basic/`sk-` values are denied; responses carry status and
  masked values only. Missing/fenced leases are denied. Quota updates reject invalid values.
- `HostedEnvironmentController` (controller side) negotiates host placement/capabilities, requests,
  renews and cancels leases, updates quotas, resolves secret references and rejects forbidden secret
  fields or credential material in host responses. Negotiation never moves a private workload to
  managed compute; a placement mismatch is a compatibility blocker.
- Workspace, sign-in, hosted runner pairing and UI journeys are owned by #119; evals exposes this
  interface and does not duplicate those systems. Secret references resolve only on the authorized
  execution host. Local/private runs keep private data local and continue to work without hosted
  sign-in.

## Lifecycle CLI and headless API

```bash
evals environment leases [--execution ID] [--phase PHASE] [--cleanup-status STATUS] [--json]
evals environment lease <leaseId> [--json]
evals environment lease-cancel <leaseId> [--epoch N] [--reason TEXT] [--actor WHO] [--json]
evals environment lease-retry-cleanup <leaseId> [--actor WHO] [--json]
evals environment inventory [--json]
evals environment reconcile [--actor WHO] [--json]
evals environment quarantine list [--status active|released] [--json]
evals environment quarantine show <quarantineId> [--json]
evals environment quarantine retry-reset <quarantineId> [--actor WHO] [--json]
```

`inventory` and `reconcile` exit `1` when leaked resources remain; `lease-retry-cleanup` and
`quarantine retry-reset` exit `1` when cleanup is still failing. Quarantine retry loads the matching
persistent server (or external service) from host-local configuration: persistent servers run a
verified reset, external-service quarantines reconcile run-owned records with the cleanup identity
and release the account only when cleanup verifies, and both fail closed when configuration is
absent or invalid. The API exposes the same behavior under
`POST /api/environment-host/quarantines/:id/retry-reset`. A quarantined external test account blocks
new trials for that provider/account before any seed or external write (`ENV_EXTERNAL_ACCOUNT_QUARANTINED`).

Headless routes under `/api/environment-host`:
`GET /inventory`, `POST /reconcile`, `GET /leases`, `GET /leases/:id`,
`POST /leases/:id/{cancel,retry-cleanup}`, `GET /quarantines`, `GET /quarantines/:id`,
`POST /quarantines/:id/retry-reset`. Every route enforces workspace scoping (`?workspace=` or
`EVALS_WORKSPACE_ID`, default `local`); cross-workspace ids return 404. Persistent quarantine retry
returns 409 `PERSISTENT_DRIVER_REQUIRED`. Fencing conflicts return 409 `ENVIRONMENT_LEASE_FENCED`.
The server loads host files from `.runtime/host-capabilities.json` and `.runtime/host-bindings.json`
(or `EVALS_HOST_CAPABILITIES_FILE` / `EVALS_HOST_BINDINGS_FILE`).

## Rehearsals and CI

- `pnpm rehearse:environments` runs the deterministic environment rehearsal. It starts the real CLI
  (`environment save`, `profile create`, `plan preview`, `plan run`, lifecycle/quarantine/inventory
  commands) against a temporary SQLite store and a fake container CLI (test double) that launches a
  loopback Nexus-compatible runtime per arm. It proves zero container commands during preview, fresh
  baseline/candidate arms in isolated scopes, faulty build B failing `assign-technician` while
  `confirm-work-order` passes, fixed build C passing, no automatic baseline promotion, and a forced
  cleanup failure flowing through quarantine, leak inventory and verified retry to zero leaks. Use
  `--json` or `--report FILE` for a machine-readable report.
- `pnpm rehearse:environments:containers` is the opt-in real container rehearsal. It requires
  `EVALS_REAL_CONTAINER_REHEARSAL=1`, `EVALS_REHEARSAL_RUNTIME_REF`,
  `EVALS_REHEARSAL_RUNTIME_DIGEST` (`sha256:<64 hex>`),
  `EVALS_REHEARSAL_POSTGRES_IMAGE_DIGEST` (`sha256:<64 hex>`) and optionally
  `EVALS_REHEARSAL_POSTGRES_IMAGE` and `EVALS_CONTAINER_COMMAND`. It provisions two concurrent real
  isolated runtimes through the host manager, verifies loopback readiness/observed build digest and
  scoped credential auth, proves the trials share no network, volume, container, port, database,
  credential or tenant, verifies cross-trial workspace storage and network membership are isolated,
  captures redacted evidence, destroys owned resources and verifies zero leaks and quarantines. It
  performs no profile deployment or model calls and exits `2` fail-closed when opt-in or approved
  digests are missing. Full Nexus profile deployment/task execution through CLI and headless API
  still requires an approved Nexus runtime image and is not yet part of this script; the
  deterministic rehearsal covers the full CLI plan workflow with a test double.
- `examples/ci/environments.yml` shows CI wiring: a PR job runs the deterministic rehearsal and
  uploads its report; an opt-in `workflow_dispatch` job runs the real container rehearsal from
  repository variables with no credentials in portable files. Existing plan CI examples cover
  platform-release gates with exit codes `0` pass, `1` behavioral failure and `3` inconclusive.
  Environment plan runs can use the same JSON output/artifact pattern; upload only restricted evidence
  and reports, never credential values.

## Versions, migration, rollback and operator controls

- **Supported versions:** evaluation environment definitions, host bindings, lease records and the
  runtime adapter contract use schema version `1.0`; the hosted/private host protocol is version
  `1.0`. Store schema v9 adds `eval_environment_leases`, `eval_environment_quarantines` and
  `eval_external_operation_receipts` additively in SQLite and Postgres; existing plans, profiles,
  targets, bundles, baselines and historical runs keep their shapes and remain readable.
- **Required configuration names:** host capability/binding files via
  `.runtime/host-capabilities.json` / `EVALS_HOST_CAPABILITIES_FILE` and
  `.runtime/host-bindings.json` / `EVALS_HOST_BINDINGS_FILE`; local container execution via
  `EVALS_CONTAINER_COMMAND` (default `podman`) and `EVALS_CONTAINER_RUNTIME_ENV`; persistent Nexus
  server config via `.runtime/persistent-servers.json` / `EVALS_PERSISTENT_SERVERS_FILE` or inline
  `EVALS_PERSISTENT_SERVERS`; external service operations via
  `.runtime/external-services.json` / `EVALS_EXTERNAL_SERVICES_FILE` or inline
  `EVALS_EXTERNAL_SERVICES`; Nexus test-scope routes on the server via
  `NEXUS_EVALUATION_TEST_CAPABILITIES=true`; workspace/actor via `EVALS_WORKSPACE_ID`,
  `EVALS_ACTOR`; vault key via `EVALS_SECRETS_KEY`; results via `EVALS_RESULTS_DIR`. Secrets and
  host paths stay out of portable plans and environment definitions.
- **Drain and rollback:** archiving an environment immediately blocks new reservations while
  preserving immutable revisions and history. Active leases can be stopped with
  `evals environment lease-cancel` / host protocol `lease.cancel`, then cleaned with `reconcile` or
  `retry-cleanup`. Setting the host-protocol quota `maxConcurrentLeases` to `0` disables new
  allocations on that host while existing evidence and bundles remain readable. Rollback to an
  earlier application version leaves the additive v9 tables and environment records intact.
- **Operator capacity:** runner `maxConcurrency`, lease TTL/heartbeat expiry, host-protocol quotas,
  quarantine inventory and `reconcile` provide capacity, expiry and orphan controls; rollout can stay
  local/private first and enable managed execution only behind host capabilities.

## Limits and unverified items

The automated suites remain hermetic and make no paid provider calls. In addition to those suites,
the following live checks were exercised on 2026-12-22 on a local development host with local Podman,
a local Nexus Agent Server image, a persistent test-only Nexus server (Postgres 17 + pgvector,
`NEXUS_EVALUATION_TEST_CAPABILITIES=true`) and an authorized host OpenRouter credential:

- **Live ephemeral Nexus + Agent Profile:** hosted Spectra created an ephemeral environment and
  pinned Nexus profile revision, leased an isolated Podman runtime + per-lease Postgres, deployed the
  profile, ran a real `openai/gpt-4o-mini` trial that invoked the `calculate` tool (`19 * 23 = 437`),
  captured native ATIF v2 evidence, released/cleaned the lease and left zero Podman
  containers/volumes/networks. The run detail UI rendered the environment provenance and 3-step
  native ATIF v2 trajectory.
- **Live persistent Nexus staging + regression:** profiles r1 (`ALPHA`) and r2 (`BETA`) were deployed
  to the persistent test server with verified reset between trials (`resetStatus: "reset"`,
  `cleanupStatus: "cleaned"`, no active quarantines). Baseline comparison reported 1 regressed case
  (`ALPHA` -> `BETA`) and rendered in `Compare & regressions`.
- **Live Codex 0.179.0 and OpenCode 2.6.3:** both standalone runtimes executed real coding tasks in
  isolated workspaces through `evals run` and hosted Spectra, produced native ATIF v2 trajectories
  with real tool calls, modified only `greet.js` in workspace diff, and passed an independent
  `node verify.mjs` verifier whose exit code/output was captured and rendered. Host auth/config seed
  files remained baseline files and were excluded from diffs.
- **Live Agno 3.3.5 AgentOS + OTLP through Spectra's environment worker:** a real Agno AgentOS
  container (Agno 3.3.5, OpenInference instrumentation, OTLP JSON exporter) was leased as an
  ephemeral environment, had the pinned `runtimeKind=agno` profile deployed through `/components`,
  and ran real `openai/gpt-4o-mini` trials. The final run (`64ccdbbf-a9bf-4487-9b36-216b00d68e58`)
  invoked the `multiply` tool (`21 * 19 = 399`), exported 4 OTLP spans with the per-trial bearer
  token into `trial_otlp`, produced ATIF v2 converted evidence and a 4-step trajectory rendered in
  Spectra, released the lease with `cleanupStatus: "cleaned"`, left zero Podman
  containers/volumes/networks or quarantines, and persisted neither the provider key nor the OTLP
  token. An earlier live run (`366d0f3d-b20d-42d8-9ab3-5e2ee3923b01`) had exposed the OTLP
  multi-flush overwrite issue fixed by emitting one buffered batch per request.
- **Live Daytona cloud sandbox:** against a real Daytona account/API key, `DaytonaSandboxHostAdapter`
  created a `daytona-small` sandbox through `/sandbox`, uploaded a workspace file through the
  toolbox `/files/upload-v2`, executed `cat`/`uname` through `/process/execute`, and verified
  destroy (delete + 404); the Spectra managed host capability (`daytona-live-runner`) selected the
  Daytona adapter for an ephemeral environment (`8ad5942b-53e9-4b73-b01c-8f5151fad5fe`), created a
  real sandbox and cleaned the lease/quarantine state, leaving the Daytona sandbox list empty. Server
  environments fail closed after provisioning because Daytona returns a sandbox workdir rather than
  an HTTP server endpoint.

Still unverified or fail-closed, and intentionally not claimed as live-tested:

- Connected and persistent Agno AgentOS execution is implemented at the installer/client level only;
  the Spectra worker fails closed for persistent Agno environments that lack a verified-reset
  capability, and no Agno server-side reset/namespace isolation contract has been exercised.
- Daytona execution of an HTTP agent server inside the sandbox (starting a server and exposing a
  reachable endpoint) is not implemented; the live checks cover sandbox lifecycle, file sync,
  bounded command execution, destroy verification and Spectra adapter selection/cleanup.
- Evals' own Postgres-backed store integration tests still require `EVALS_TEST_DATABASE_URL`;
  SQLite tests/migrations are covered locally, while the persistent Nexus server used local
  Postgres 17 above.
- Real external test accounts (API-key tools, OAuth MCP servers), external write/cleanup receipts and
  paid inference budgets remain opt-in; cleanup failures quarantine the account/lease and block
  release.
- Hosted private-runner pairing/browser journeys and Modal cloud sandboxes are out of scope for this
  note; evals-side host protocol tests cover negotiation, leases, quotas, redaction, cancellation and
  fencing.
- Resumed Codex sessions and intentionally interrupted OpenCode captures remain opt-in live checks.

