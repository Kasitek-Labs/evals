# Evaluation control plane and interactive harness

Control plane for the agent evaluation and observability service. It owns the sandbox
registry, the sandbox version manifest, workspace, agent, outcome and interactive
session references. It also runs versioned evaluation datasets, grades trials and
writes private job bundles. A terminal client uses normal product APIs to configure
an agent, chat, read the transcript and inspect saved outcomes.

## Current boundary

- Create, list, inspect and delete persistent Agents sandboxes.
- Record code, image, schema, migration, config, runtime, model-route and adapter
  versions for every sandbox.
- Register the product workspace that belongs to a sandbox.
- Record agent versions, saved outcomes and interactive sessions. Interactive
  session references do not copy transcript text; eval runs separately store their
  own transcripts, traces and job bundles as private evaluation evidence.
- Run versioned eval datasets, grade deterministic and judge criteria, compare
  baselines and export Harbor-style job bundles.
- Configure and chat through normal Agents product sessions.
- Provision a local Agents sandbox with its own database, bucket, API, worker,
  Restate deployment and workspace.
- Attach a real central-billing sandbox plan to every provisioned Agents
  sandbox and to the Agents runtime paired with a Growth sandbox.
- Fail closed if the sandbox database is not the persistent `agents_evals`
  database, if it matches the product database, or if live models, production
  identity or an open network policy is configured.
- Update, destroy, retention, Agency, MCP and hosted provisioning are later
  phases.

The service is intentionally separate from `apps/evals/`, which remains a client
prototype. The service is the control plane; the client is one consumer.

## Layout

```text
services/evals/
  migrations/          control-plane schema
  src/config.ts        environment and operator configuration
  src/guard.ts         fail-closed sandbox checks
  src/version.ts       sandbox version manifest
  src/store.ts         sandbox, workspace, agent, outcome and session registry
  src/api.ts           Fastify operator API
  src/api-main.ts      service entry point
  src/harness/setup.ts normal-API sandbox setup client
  src/harness/interactive.ts service-backed session, chat and transcript client
  src/cli.ts           terminal client
  src/migrate.ts       migration runner
  tests/               guard, manifest and API tests
```

## Configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `EVALS_DATABASE_URL` | yes | Control-plane PostgreSQL database. Must differ from the sandbox and product databases. |
| `EVALS_OPERATOR_TOKEN` | yes | Bearer token for the operator API. At least 32 bytes. |
| `EVALS_ENVIRONMENT` | no | `local` or `test` by default. `production` is rejected. |
| `EVALS_HOST` | no | Bind host. Default `127.0.0.1`. |
| `EVALS_PORT` | no | Bind port. Default `4600`. |
| `AGENTS_EVALS_DATABASE_URL` | yes | Persistent Agents sandbox database. Must be exactly `agents_evals`. |
| `AGENTS_PRODUCT_DATABASE_URL` | yes | Product database used only for isolation comparison. Falls back to `AGENTS_DATABASE_URL`. |
| `AGENTS_BILLING_ENFORCEMENT` | no | Control-plane product environment only. Provisioned child runtimes always override it to `1`. |
| `EVALS_BILLING_SANDBOX_URL` | yes for provisioning | Central billing service URL used to attach sandbox plans. |
| `EVALS_BILLING_SANDBOX_SECRET` | yes for provisioning | Sandbox entitlement secret, at least 32 bytes. Must be provided with the URL. |
| `EVALS_MODEL_MODE` | no | Must be `deterministic`. |
| `EVALS_IDENTITY_MODE` | no | Must be `seed`. |
| `EVALS_NETWORK_POLICY` | no | Must be `loopback`. |
| `EVALS_REPO_ROOT` | no | Repository root for schema and git metadata. |
| `EVALS_JOB_DIR` | no | Job bundle root. Default `<repo>/.runtime/evals/jobs`. |
| `EVALS_STAGING_DIR` | no | Trial artifact staging root. Default `<repo>/.runtime/evals/staging`. |
| `EVALS_ARTIFACT_MAX_BYTES` | no | Per-artifact byte cap. Default 10 MiB. |
| `EVALS_ARTIFACT_MAX_TOTAL_BYTES` | no | Per-trial artifact byte cap. Default 50 MiB. |
| `EVALS_JOB_RETENTION_DAYS` | no | Default prune age. Default 30 days. |
| `EVALS_MAX_CONCURRENT_ATTEMPTS` | no | Runner slot budget. Default 4. |
| `EVALS_CODE_REVISION` | no | Override the git revision when git metadata is unavailable. |
| `EVALS_IMAGE_DIGEST` | no | Image identity. Default `local-build`. |
| `EVALS_RUNTIME_VERSION` | no | Runtime version. Default `1.7.13`. |
| `EVALS_MODEL_ID` | no | Model identity for the route digest. Default `deterministic-provider-fixture`. |
| `EVALS_ADAPTER_VERSIONS` | no | JSON object of adapter versions. Default `{"core":"1","harbor":"0.24.0"}`. |
| `EVALS_LOG_LEVEL` | no | Fastify log level. |

The service never returns database URLs or credentials. The operator token is
redacted from request logs.

### Client configuration

The terminal client reads its own environment. It never prints session cookies,
model keys or operator tokens.

| Variable | Required | Purpose |
| --- | --- | --- |
| `EVALS_API_URL` | no | Control-plane URL. Default `http://127.0.0.1:4600`. |
| `EVALS_OPERATOR_TOKEN` | yes | Operator token for session and outcome references. |
| `EVALS_SANDBOX_ID` | no | Default sandbox for commands that omit `--sandbox`. |
| `AGENTS_BASE_URL` | setup, chat, transcript, records | Agents product origin. |
| `AGENTS_ORIGIN` | no | Request `Origin`. Defaults to the origin of `AGENTS_BASE_URL`. |
| `AGENTS_ORGANIZATION_ID` | setup, chat, transcript, records | Agents workspace id. |
| `AGENTS_OWNER_SESSION` | setup, chat, transcript, records | Normal owner session token. |
| `AGENTS_SESSION_COOKIE_NAME` | no | Cookie name. Default `agents_session`. |
| `AGENTS_MODEL_API_KEY` | setup when the file omits it | Model provider key. |
| `AGENTS_MEMBER_SESSION` | no | Optional second-member session used by setup. |

## Migrate and run

```sh
pnpm --filter @kasitek/evals-service migrate
pnpm --filter @kasitek/evals-service start
```

For development:

```sh
pnpm --filter @kasitek/evals-service dev
```

The service applies pending migrations on startup as well as through the explicit
migrate command.

## API

All routes except health require `Authorization: Bearer $EVALS_OPERATOR_TOKEN`.

### Create a sandbox

```sh
curl -sS http://127.0.0.1:4600/v1/sandboxes \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{}'
```

Optional fields: `product` (`agents` or `growth`), `codeRevision`, `imageDigest`,
`schemaVersion`, `migrationChecksum`, `configDigest`, `runtimeVersion`,
`modelRoutesDigest`, `adapterVersions`, and an initial `workspaceRef`.

The service computes every missing manifest field. It refuses to create a sandbox
if a required field is incomplete or invalid.

Without `provision: true`, this creates a control-plane record only. The Evals UI uses
the provisioning path:

```sh
curl -sS http://127.0.0.1:4600/v1/sandboxes \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "product":"agents",
    "provision":true,
    "profile":"local",
    "workspaceName":"Acme support",
    "label":"Support experiments"
  }'
```

The response is `202` with status `provisioning`. Poll
`GET /v1/sandboxes/:id` until status is `ready` or `failed`. Each result includes
ordered `provisioningSteps` and, when ready, the local `runtime` metadata.

For `product: "growth"`, the request creates a Growth sandbox and a paired
Agents runtime sandbox. The Growth runtime uses the signed Growth → Agents
service keys and records the pair in `GET /v1/sandboxes/:id`.

### Connect an API environment

A deployed product can be recorded without provisioning it. This is the path an
external product uses: it owns the deployment and the evaluation service reaches
it through an Agents application credential.

Create a test organization in a deployment Evals already has an owner session
for. The operator supplies no organization, application or credential:

```sh
curl -sS http://127.0.0.1:4600/v1/api-environments/test \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name":"Agents local test",
    "baseUrl":"http://127.0.0.1:4100",
    "organizationName":"Evals test org"
  }'
```

The service creates the organization, an agent, and an application with
`agents:read`, `agents:manage` and `agents:publish`, then connects the
environment and records the bootstrap agent. The owner session comes from a
connected sandbox whose `runtime.apiUrl` matches the base URL.

To connect an existing application credential instead:

```sh
curl -sS http://127.0.0.1:4600/v1/api-environments \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "name":"Agents staging",
    "baseUrl":"https://agents.staging.example.com",
    "organizationId":"<organization-uuid>",
    "applicationId":"<application-uuid>",
    "credential":"kat_..."
  }'
```

The service validates the credential with `GET /v1/agents`, writes it to
`.audit/api-environments/<id>/credential.json` at mode `0600`, and records an
environment with `profile = api` and `runtime.kind = api`.

Create and configure an agent through the application API:

```sh
POST /v1/sandboxes/:id/api-agents
{
  "name":"Support API agent",
  "purpose":"Answer customer questions",
  "instructions":"Answer from approved knowledge only.",
  "configuration": { "tools":["memory.search"], "memory":{"enabled":true}, "...":"..." },
  "publish":true
}
```

The service calls `POST /v1/agents`, previews and patches the configuration using
the returned `draftRevision`, publishes the version and records an agent
reference. `GET /v1/sandboxes/:id/api-agents` lists the application's agents with
their current version, draft revision and Evals reference.

`POST /v1/sandboxes/:id/chat` runs an API agent through `POST /v1/runs`, waits for
the run to settle and records the turn and messages in Evals. The application
credential needs `runs:start` and `runs:read`; the test-organization flow requests
them. `GET /v1/sandboxes/:id/sessions/:sessionId/messages` returns the recorded
messages for API environments. `GET /v1/sandboxes/:id/agents/:agentRefId/activity`
reads the run trace from `GET /v1/runs/:taskId/activity` and feeds the same Activity
panel used by sandbox agents.

Deleting an API environment removes the credential file and retires the record.
It does not change the deployment.

The local provisioner currently:

1. Creates `agents_sandbox_<id>` on the local PostgreSQL server.
2. Applies the Agents schema through the product-owned setup command.
3. Creates a dedicated object-storage bucket.
4. Starts a dedicated Agents API and worker with its own ports, detached from the
   control-plane process.
5. Registers the worker with the local Restate deployment, forcing discovery of
   the sandbox's namespaced services.
6. Bootstraps an owner and workspace through the product-owned
   `bootstrap-sandbox` command.
7. Calls `POST /internal/sandbox/entitlement` to attach
   `agents-sandbox-unlimited` and records the billing account, subscription, plan
   key and version in the sandbox runtime.
8. Writes a local owner session file under `.audit/sandboxes/<sandbox-id>/`
   with mode `0600`; the token is not stored in the control plane.

For a Growth pair it then:

1. Creates `growth_sandbox_<id>` and applies the Growth Prisma migrations.
2. Starts a dedicated Growth API with its own port.
3. Bootstraps the Growth owner, business organization, BusinessProfile and a
   local owner session through `src/bootstrap-sandbox.ts`.
4. Attaches `growth-sandbox-unlimited` to the Growth account and
   `agents-sandbox-unlimited` to the paired Agents account.
5. Starts the `growth-agent-setup-worker` against the paired Agents API.
6. Waits for Growth agent setup to reach `ready` and records the Growth
   business workspace on the paired Agents sandbox.
7. Records the Growth/Agents pair, billing metadata and both session files.

Local provisioning requires the product environment files, PostgreSQL access to
create databases, Growth Prisma migration privileges, MinIO/S3 credentials, a
running Restate admin endpoint, Docker socket access to discover the bridge
gateway, the product `tsx` loaders, and a non-production billing service with
sandbox plans seeded and `BILLING_SANDBOX_SECRET` configured. Growth pairing also requires the existing
signed Growth/Agents keys and managed model profile. It is a development/local
provisioner, not the Phase 5 hosted lifecycle. Growth web, non-agent Growth
workers, hosted lifecycle and retention are not implemented yet.

All sandbox workers share the local Restate server. To prevent one sandbox from
taking over another sandbox's workflows, each Agents runtime registers its
services under the stable prefix `sbx-<sandbox-id>`. The product keeps the
logical workflow names in its published compositions; only Restate registration
and dispatch use the prefixed name. Worker registration forces rediscovery so a
restarted worker replaces its previous service revision.

### List and inspect

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes?limit=50" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"

curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

### Delete

Deleting a sandbox stops its recorded API and worker processes, drops its product
database, removes its local files, and retires the control-plane record. Deleting
either side of a Growth/Agents pair deletes both sandboxes.

```sh
curl -sS -X DELETE "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

Bulk deletion requires an explicit confirmation body:

```sh
curl -sS -X DELETE "http://127.0.0.1:4600/v1/sandboxes" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"confirm":"DELETE"}'
```

The registry record and its session/outcome references remain retired for audit;
the runtime resources and product database are removed. Central-billing sandbox
accounts and zero-priced subscriptions are retained. Object-storage bucket deletion
is best effort because a non-empty bucket may require manual cleanup.
Provisioning sandboxes cannot be deleted until their current step fails or
finishes.

### Restart a runtime

Local sandbox processes can be stopped by a desktop or host restart. The runtime
restart endpoint starts the recorded Agents API and worker again and re-registers the
worker with Restate. For a Growth sandbox it restarts the paired Agents runtime.

```sh
curl -sS -X POST "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/runtime/restart" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

The Evals client exposes the same action as **Restart runtime** on the sandbox detail
page and on the chat error state. The service also checks ready sandboxes every 10
seconds and restarts a stopped local runtime automatically. If the Growth runtime is
unavailable, the Agents tab returns a clear error instead of an empty list.

### Agent setup

Agent setup makes sandbox agent configuration repeatable. The control plane stores
each versioned configuration as an immutable profile record; the Evals UI and
API call the resulting thing an agent. A setup targets either the existing platform
Assistant or a new business agent, and is applied through normal Agents APIs.

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/agent-profiles" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"

curl -sS -X POST "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/agent-profiles" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "workspaceRefId":"<workspace-ref>",
    "spec":{
      "targetType":"business_agent",
      "agentName":"Customer support",
      "instructions":"Answer from approved knowledge only.",
      "configuration":{"tools":["tasks.inspect","knowledge.search","knowledge.read"]},
      "knowledge":{"title":"Support policy","content":"..."},
      "responsibilities":["answer-questions","customer-support"]
    }
  }'

curl -sS -X POST "http://127.0.0.1:4600/v1/agent-profiles/$PROFILE_ID/apply" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"idempotencyKey":"setup-one"}'
```

Applying a profile creates an immutable profile version, configures/publishes the
agent, reads it back, and records the agent reference. A new version can be created
with `POST /v1/agent-profiles/:id/versions`. Profiles can target the platform
Assistant, the product customer-service offering, or a custom agent configuration.
Custom profiles accept the full non-channel agent configuration and are merged over
the platform Assistant draft. The first tool capability uses the product's built-in
knowledge and handoff tools. External calendar credentials are not copied into the
sandbox; a calendar connection fixture remains a separate provider-integration step.

### Agent templates

Common agent configurations live as JSON files in
`services/evals/templates/agents/`. Each file has a stable key, a display name, a
description and a complete profile spec:

```json
{
  "key": "support-basic",
  "name": "Support agent — basic",
  "description": "Customer-service offering with policy answers and human handoff.",
  "spec": {
    "targetType": "business_agent",
    "agentName": "Support agent",
    "instructions": "...",
    "knowledge": { "title": "Support policy", "content": "..." },
    "responsibilities": ["answer-questions", "customer-support"]
  }
}
```

The catalogue is available at `GET /v1/agent-templates` and is exposed in the
client's **New profile** dialog as **Template**. Selecting a template fills the
form; every field remains editable before the profile is created. Creating a
profile or a new version starts its setup immediately. Templates cover
the platform Assistant, basic and full customer service, bookings intent,
enquiries, a strict policy assistant, a FAQ specialist and a custom research
agent.

Templates are validated when loaded. Malformed JSON, duplicate keys, invalid keys
and invalid profile specs fail the endpoint with `template_invalid` rather than
applying a partial configuration.

### Sandbox sync

`POST /v1/sandboxes/:id/sync` applies current product migrations, force-restarts the
runtime, runs smoke checks and records a new immutable sandbox version. Active
conversations block the update. For Growth it updates both the Growth runtime and
the paired Agents runtime. The client exposes this as **Update sandbox**.

```sh
curl -sS -X POST "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/sync" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"confirm":"UPDATE"}'
```

### Product agents and chat

The service reads the product workspace through the normal product API and registers
each available agent as an immutable control-plane reference. Growth returns its
default agents (`Growth assistant`, `Research`, `Content`, `Campaigns`). Agents
returns the workspace agents, including the platform Assistant.

Agents conversation reads return settled tasks rather than a message list. The
service maps each task input and output to user and assistant messages, so the
chat response and session message endpoint expose the transcript.

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/product-agents" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

Start or continue a conversation through the product API:

```sh
curl -sS -X POST "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/chat" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"agentRefId":"<agent-ref>","message":"Hello"}'
```

Include `sessionId` to continue an existing conversation. The service records the
product task and digests in the control plane. Read the full product transcript with:

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/sessions/$SESSION_ID/messages" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

The client uses these routes for its Agents tab and chat page.

Growth model selection is feature-level and applies to new messages, matching the
Growth product. The sandbox provisioning expands the Growth model grant to the full
local provider catalogue, so the chat model picker is not limited to the single
managed default.

Agents model selection reads the sandbox organization's active model-provider
connections and their cached catalogue. The chat picker filters by provider, shows
the organization default and every discovered model, and names the connection when a
provider has more than one. Selecting a model updates the organization default;
inherited agent configurations use it on the next message without republishing the
agent version.

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/agents/$AGENT_REF_ID/models" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"

curl -sS -X POST "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/agents/$AGENT_REF_ID/model" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"kind":"connection","connectionId":"<connection>","modelId":"<model>"}'
```

### Register a workspace

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/workspaces" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{"productWorkspaceId":"<agents-organization-id>","label":"Persistent workspace"}'
```

### Record and read agent references

The control plane stores the product agent, immutable version, source revisions and digest
identity for every configured sandbox agent.

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/agents" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "workspaceRefId":"<workspace-ref-id>",
    "productAgentId":"<agents-agent-id>",
    "productVersionId":"<agents-version-id>",
    "sourceIds":["<source-id>"],
    "compositionDigest":"<64-hex>",
    "modelRoutesDigest":"<64-hex>"
  }'

curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/agents" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

`GET /v1/sandboxes/:id/agents/:agentRefId` reads one reference. Duplicate agent
versions return `409 AGENT_REF_EXISTS`; a workspace reference from another sandbox
is rejected.

### Record and read outcome references

An outcome reference links a submitted product outcome to the exact sandbox,
workspace, agent version and task. It is independent of the task transcript.

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/outcomes" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "workspaceRefId":"<workspace-ref-id>",
    "agentRefId":"<agent-ref-id>",
    "kind":"enquiry",
    "productOutcomeId":"<enquiry-id>",
    "productRecordId":"<customer-record-id>",
    "status":"submitted",
    "taskId":"<task-id>",
    "requestDigest":"<64-hex>",
    "responseDigest":"<64-hex>"
  }'

curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/outcomes" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

`GET /v1/sandboxes/:id/outcomes/:outcomeRefId` reads one reference. A duplicate
sandbox/kind/product outcome returns `409 OUTCOME_REF_EXISTS`. The reference
must belong to the same sandbox, workspace and agent reference.

### Record and read interactive sessions

An interactive session links one product conversation to the sandbox, workspace and
agent reference. Each turn links the product task and stores only input/output
digests and state. Transcript text stays in the product.

```sh
curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/sessions" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "workspaceRefId":"<workspace-ref-id>",
    "agentRefId":"<agent-ref-id>",
    "productConversationId":"<conversation-id>",
    "productTaskId":"<first-task-id>",
    "inputDigest":"<64-hex>",
    "outputDigest":"<64-hex>",
    "state":"completed"
  }'

curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/sessions/$SESSION_ID/turns" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN" \
  -H "content-type: application/json" \
  -d '{
    "productTaskId":"<second-task-id>",
    "inputDigest":"<64-hex>",
    "outputDigest":"<64-hex>",
    "state":"completed"
  }'

curl -sS "http://127.0.0.1:4600/v1/sandboxes/$SANDBOX_ID/sessions" \
  -H "authorization: Bearer $EVALS_OPERATOR_TOKEN"
```

`GET /v1/sandboxes/:id/sessions/:sessionId` returns the session and ordered turns.
Session creation is idempotent by product conversation. Turn creation is idempotent
by product task; a different input digest returns `409 TURN_CONFLICT`.

### Normal-API setup client

`services/evals/src/harness/setup.ts` configures a sandbox through the normal Agents
HTTP APIs with a workspace user session:

- model provider connection and default
- knowledge import, extraction and approval
- agent creation, configuration and immutable version
- model-route preview
- second workspace member through the member API, including a denied owner action
- agent, version and source read-back
- control-plane agent reference recording

The client does not import product runtime source. The caller supplies the
product-specific agent configuration. The persistent fixture uses the client for
both first-run creation and later-run reuse.

## Interactive terminal client

The client drives the product through normal HTTP APIs and records session and turn
references in the control plane.

```sh
pnpm --filter @kasitek/evals-service client view --sandbox "$SANDBOX_ID"
pnpm --filter @kasitek/evals-service client setup --sandbox "$SANDBOX_ID" --file setup.json
pnpm --filter @kasitek/evals-service client chat --sandbox "$SANDBOX_ID" --agent-ref "$AGENT_REF" --message "What are the opening hours?"
pnpm --filter @kasitek/evals-service client chat --sandbox "$SANDBOX_ID" --session "$SESSION_ID" --message "Can you repeat that?"
pnpm --filter @kasitek/evals-service client transcript --sandbox "$SANDBOX_ID" "$SESSION_ID"
pnpm --filter @kasitek/evals-service client records --sandbox "$SANDBOX_ID" --outcome "$OUTCOME_REF"
```

Add `--json` for machine-readable output. `view` shows the sandbox version,
workspaces, agent references, sessions and saved outcomes. `transcript` shows both
sides of each turn, operations and tool calls, task events and evidence citations.
`records` reads the saved enquiry and projected customer record through staff APIs.

The setup file contains product configuration, not credentials:

```json
{
  "model": {
    "providerId": "openrouter",
    "name": "Sandbox model",
    "modelId": "nvidia/nemotron-3-super-120b-a12b:free"
  },
  "knowledge": {
    "title": "Opening hours",
    "content": "The office opens at nine.",
    "visibility": "private"
  },
  "agent": {
    "name": "Interactive fixture",
    "configuration": {},
    "instructions": "Answer using approved knowledge."
  },
  "member": { "email": "member@example.test" }
}
```

Pass the model key in `AGENTS_MODEL_API_KEY` and any member session in
`AGENTS_MEMBER_SESSION`. `setup` reuses an existing model connection, knowledge
source and member, publishes an immutable agent version only when it creates a new
agent, and records the agent reference in the control plane.

## Persistent sandbox verification

The verification uses one persistent `agents_evals` database, one persistent
object-storage bucket and three sequential fixture runs. Each fixture run starts
and stops its own app and worker, so the later runs also exercise restart
persistence.

1. Create the control-plane database on the eval Postgres.
2. Start a persistent MinIO instance and note its endpoint, bucket and credentials.
3. Start the service with the environment above.
4. Create a sandbox through `POST /v1/sandboxes`.
5. Run the Agents fixture in sandbox mode with the sandbox id and version:

```sh
node --env-file=products/agents/api/.env \
  --env-file=products/agents/api/.env.evals \
  --import ./products/agents/api/node_modules/tsx/dist/loader.mjs \
  products/agents/api/test/harbor-fixture.ts
```

Required fixture environment:

```sh
AGENTS_EVAL_DATABASE_MODE=sandbox
AGENTS_EVAL_SANDBOX_ID=<sandbox-id>
AGENTS_EVAL_SANDBOX_VERSION=<sandbox-version-id>
AGENTS_EVAL_SANDBOX_EVIDENCE_DIR=.audit/sandbox/<sandbox-id>
AGENTS_EVAL_SANDBOX_MODEL_VAULT_KEY=<stable-base64-32-byte-key>
EVALS_API_URL=http://127.0.0.1:4600
EVALS_OPERATOR_TOKEN=<same operator token>
AGENTS_S3_ENDPOINT=http://127.0.0.1:<minio-port>
AGENTS_S3_REGION=us-east-1
AGENTS_S3_BUCKET=agents-evals-sandbox
AGENTS_S3_ACCESS_KEY_ID=<minio-access-key>
AGENTS_S3_SECRET_ACCESS_KEY=<minio-secret>
AGENTS_BILLING_ENFORCEMENT=0
EVALS_MODEL_MODE=deterministic
EVALS_IDENTITY_MODE=seed
EVALS_NETWORK_POLICY=loopback
```

The fixture reuses the same account, workspace, user, knowledge source, model
connection and published agent version on later runs. It writes
`run-*.json`, `latest.json` and the core acceptance evidence under the evidence
directory. The agent and source ids must match across runs.

For interactive use, build the service first so `services/evals/dist/cli.js`
exists, then run the same fixture with `AGENTS_EVAL_OUTCOME=interactive` and a
distinct `AGENTS_EVAL_INTERACTIVE_AGENT_NAME`. The fixture configures the
agent through the terminal client, sends two turns in one conversation, records the
session and turns, reads the transcript and saved outcome, and runs the client's
`transcript`, `view` and `records` commands. A second run writes
`interactive-restart.json` after reading the same session and outcome without
creating another task. Evidence is written under the sandbox directory as
`interactive-session.json`, `interactive-restart.json`, `cli-transcript*.json`,
`cli-view*.json` and `cli-records*.json`.

The fixture looks up the sandbox version before starting. A missing, inactive or
mismatched version fails before any product work begins.

Persistent sandbox runs use normal product tasks. The product's evaluation-trial
API reserves an agent for one isolated trial, so that path remains exclusive to
the per-run mode. Do not use both paths on the same agent.

The fixture's per-run database path remains available with
`AGENTS_EVAL_DATABASE_MODE=per-run`. Use it only for destructive or load tests.
The service does not accept a per-run database as a persistent sandbox.

### Job artifacts

Every completed run writes a Harbor-style job directory under `EVALS_JOB_DIR`
(default `<repo>/.runtime/evals/jobs`). Postgres remains the source of truth;
files are derived exports and can be regenerated.

```text
<job-dir>/
  config.json
  lock.json
  result.json
  summary.md
  trials.csv
  dataset.json
  metrics.json
  calibration.json
  history.json
  <case-key>__<agent-slug>__attempt-<n>/
    config.json
    result.json
    agent/
      trajectory.json
      trajectory.md
      transcript.md
      native-export.json
    verifier/
      grades.json
      reward.txt
    artifacts/
      manifest.json
      ...collected files
```

`config.json` holds the requested job configuration. `lock.json` holds the
resolved IDs, versions and digests. `result.json` holds the job summary and
trial index. `metrics.json` holds per-case, verifier, tool and failure
aggregates, including a Wilson 95% interval. `history.json` holds recent jobs
for the same dataset and agent. Each trial has its own case input, result,
trajectory, transcript, verifier evidence, reward and collected artifacts.
Agents sandboxes also record the native `execution-export.v1` history.
Application API environments record artifact collection as unavailable until
they expose an export route.

Artifacts are written automatically when a run completes. Generate or
regenerate them for completed, failed or cancelled runs:

```sh
POST /v1/eval-runs/:id/artifacts
GET  /v1/eval-runs/:id/artifacts
GET  /v1/eval-runs/:id/artifacts/file?path=summary.md
GET  /v1/eval-runs/:id/insights
GET  /v1/eval-runs/:id/history?limit=10
```

The CLI exposes the same generation path:

```sh
pnpm --filter @kasitek/evals-service exec tsx src/eval-cli.ts artifacts <runId>
pnpm --filter @kasitek/evals-service exec tsx src/eval-cli.ts artifacts --all --limit 30
pnpm --filter @kasitek/evals-service exec tsx src/eval-cli.ts dataset import services/evals/datasets/research-web-search.json
pnpm --filter @kasitek/evals-service exec tsx src/eval-cli.ts prune --days 30 --dry-run
```

The release gate wraps `run` and `compare` and exits non-zero on a failed run,
low pass rate or regression:

```sh
pnpm eval:release-gate --dataset-version <id> --agent <ref> --baseline <runId> --k 3
```

The job directory is private evidence. Transcripts and tool payloads can
contain customer data. Downloads require the operator token. Paths are resolved
inside the job root; absolute paths, `..`, null bytes, symlinks and directories
are rejected. Generation is atomic and never fails the evaluation run.

## Tests

```sh
EVALS_TEST_DATABASE_URL=postgresql://control@127.0.0.1:5432/evals_service_test \
  pnpm --filter @kasitek/evals-service test
```

The API, eval-store, artifact and job API tests migrate the test database and
truncate only the `evals` tables. They cover sandbox, workspace, agent, outcome,
interactive session/turn and provisioning-state references; dataset versioning
and immutability; one in-flight attempt per agent; completion and summaries;
judge calibration; comparison; case-from-trace; job/trial bundle generation;
path traversal and symlink rejection; and the insights, history and artifact
download routes. Test files run one at a time because each suite truncates the
shared test schema. Guard and manifest tests do not need a database.

## Release impact

- Documentation: this README, the Evals client README and the root architecture
  map. No Agents user-facing route or feature-map entry changes.
- Analytics: not applicable to the local harness.
- Logging: structured session/turn references, artifact generation failures and
  run ids; authorization and transcript/evidence payloads are not logged.
  Interactive transcripts stay in the product; eval transcripts and traces are
  private evidence under `EVALS_JOB_DIR`.
- Versioning: service package, additive control-plane migrations, artifact
  schemas (`kasitek-eval-*`) and the sandbox version manifest.
- Validation: typecheck, build, service tests, boundary check, a two-turn
  create/restart interactive run, a UI-created local sandbox, job artifact
  generation/download, staged artifact checksum/size/path checks, fixture import
  and prune dry-run.
- Rollout: local and development only; no production deployment. Set
  `EVALS_JOB_DIR` to a persistent shared volume when the service runs outside
  the local host.
- Rollback: stop the client and service. Product data, prior session references
  and outcome references remain readable.
- Migration: additive `evals` control-plane schema only; no product data
  migration. Each local sandbox creates a fresh product database.

## Evaluation harness

Datasets are versioned case sets. A case has one or more user turns and a list of graders. A run targets one agent reference and stores every attempt, transcript, trace, latency, tokens and grades.

### Data

Migrations `010`-`012` add `eval_datasets`, `eval_dataset_versions`, `eval_cases`, `eval_runs`, `eval_attempts`, `eval_grades` and `eval_judge_reviews`. A run manifest records the environment, agent version, composition and model-route digests, dataset version, grader set, `k` and judge model. Dataset versions are immutable once a run references them.

### Execution

Runs use the shared `runTurn` path: the sandbox owner session for Agents and Growth, and `/v1/runs` plus `/v1/runs/:taskId/activity` for API environments. Eval runs do not create interactive sessions.

The runner ranks pending attempts per agent, claims at most one per agent per pass, and guards the update on `pending` so concurrent claims cannot take the same attempt. It executes one attempt at a time per agent and resets interrupted attempts on startup so a restart resumes. `k` attempts per case produce `pass@k` (at least one) and `pass^k` (all attempts).

### Graders

Deterministic graders: `contains`, `not_contains`, `contains_any`, `regex`, `equals`, `tool_called`, `tool_not_called`, `tool_sequence`, `no_failed_tools`, `max_latency_ms`, `max_tokens`, `outcome_saved`, `web_source_cited`, `artifact_created` and `child_delegated`.

String graders are case- and whitespace-insensitive by default; set
`caseSensitive: true` to opt out. `scope` is `last` by default for positive text
graders and `all_assistant` for `not_contains`. Tool graders inspect only
`tool`, `delegation` and `resource` operations, and `tool_called` /
`tool_sequence` require `state: completed` unless `requireSuccess: false`.
Grader specs are validated at case save time; unknown types, missing fields and
invalid regexes return a 400.

The judge uses OpenRouter. Set `EVALS_JUDGE_API_KEY` (falls back to `OPENROUTER_API_KEY`) and optionally `EVALS_JUDGE_BASE_URL`. The run selects a model from `GET /v1/judge-models`; `deepseek/deepseek-v4.1-flash-1017` is the default. Judge output is validated and must contain an exact evidence quote. A judge error is a failed grade, never a pass. Human reviews measure agreement.

### Routes

```text
GET  /v1/eval-agents
GET  /v1/judge-models
GET/POST /v1/eval-datasets
GET  /v1/eval-datasets/:id
POST /v1/eval-datasets/:id/versions
POST /v1/eval-dataset-versions/:id/cases
PATCH/DELETE /v1/eval-cases/:id
POST /v1/eval-runs
GET  /v1/eval-runs
GET  /v1/eval-runs/:id
POST /v1/eval-runs/:id/cancel
POST /v1/eval-runs/:id/baseline
GET  /v1/eval-runs/:id/compare?baseline=<runId>
GET  /v1/eval-runs/:id/calibration
POST /v1/eval-grades/:id/review
POST /v1/eval-runs/:id/attempts/:attemptId/case
```

### CLI

```sh
pnpm --filter @kasitek/evals-service exec tsx src/eval-cli.ts run \
  --dataset-version <id> --agent <ref> --k 3 \
  --judge-model deepseek/deepseek-v4.1-flash-1017 --min-pass 0.8

pnpm --filter @kasitek/evals-service exec tsx src/eval-cli.ts compare <runId> \
  --baseline <runId>
```

`run` exits non-zero on failed attempts or a pass rate below `--min-pass`. `compare` exits non-zero when the candidate regresses a case.
