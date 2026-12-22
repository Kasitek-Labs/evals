# OTLP trace ingestion and non-Nexus structured evidence

Spectra accepts the same durable trajectory evidence contract from native
Nexus, CLI runtime session artifacts, plain HTTP/ATIF imports and OpenTelemetry
(OTLP) traces. No Nexus server or Harbor runner is required.

## OTLP HTTP JSON ingestion API

The standalone server (`evals serve`) exposes two routes:

### 1. Issue a scoped, short-lived trace token

`POST /api/otlp/scopes` (protected by `EVALS_API_TOKEN` when configured):

```json
{
  "workspaceId": "ws-1",
  "trialKey": "suite-a:case-a:1",
  "runId": "run-1",
  "taskId": "case-a",
  "trial": 1,
  "suiteId": "suite-a",
  "ttlMs": 900000
}
```

Response:

```json
{
  "scope": { "workspaceId": "ws-1", "trialKey": "suite-a:case-a:1", "runId": "run-1", "expiresAt": 1890000000000 },
  "token": "evals_otlp_v1.<claims>.<hmac>",
  "issuedAt": "2026-12-21T18:00:00.000Z",
  "expiresAt": "2026-12-21T18:15:00.000Z",
  "endpoint": "/api/otlp/v1/traces",
  "authorizationHeader": "Bearer evals_otlp_v1...",
  "mappingVersion": "1.0.0"
}
```

- Tokens are HMAC-SHA256 signed with `EVALS_OTLP_SECRET`
  (`EVALS_OTLP_SECRET` is optional; without it the server generates a random
  process secret so restart invalidates outstanding tokens). Default TTL is 15
  minutes; maximum is 60 minutes; expired or tampered tokens are rejected
  (`OTLP_TOKEN_EXPIRED` / `OTLP_TOKEN_INVALID`, HTTP 401).
- The token is the **only** source of workspace/trial scope. Caller-supplied
  `workspace.id`, `evals.workspace_id`, `evals.trial_key`, `evals.run_id` and
  similar attributes are never trusted for routing; if present and conflicting
  with the token claims the batch is rejected with `OTLP_SCOPE_MISMATCH`
  (HTTP 403). A batch cannot write into another trial or workspace.

### 2. Export traces

`POST /api/otlp/v1/traces` with `Authorization: Bearer <scope-token>` and
`Content-Type: application/json` (JSON encoding only; protobuf content types
return HTTP 415). The body is standard OTLP JSON trace export
(`resourceSpans[].scopeSpans[].spans[]`, camelCase or snake_case accepted) or
NDJSON batches. Payloads are bounded at 5 MiB and 20,000 spans
(`OTLP_PAYLOAD_TOO_LARGE` / `OTLP_TOO_MANY_SPANS`, HTTP 413).

Successful ingestion is idempotent and returns the mapping result plus
validated evidence and a stored artifact reference:

```json
{
  "accepted": true,
  "traceIds": ["eeee..."],
  "acceptedSpans": 3,
  "duplicateSpans": 0,
  "overlappingDeduplicated": 0,
  "rejectedSpans": 0,
  "mappingVersion": "1.0.0",
  "producer": "spectra-otlp-mapper@1.0.0",
  "coverage": { "trajectory": "reported", "model_calls": "reported", "tokens": "reported" },
  "metrics": { "modelAttempts": 1, "toolCalls": 1, "inputTokens": 40, "outputTokens": 8 },
  "evidence": { "schemaVersion": "ATIF-v2.0", "source": "converted", "captureMode": "import" },
  "artifact": { "key": "otlp/ws-1/suite-a-case-a-1/<trace>.atif-v2.json", "sha256": "..." }
}
```

Replayed batches/spans are deduplicated by `(traceId, spanId)` and identical
content hash: a full replay returns `duplicateBatch: true`, `accepted: false`,
`acceptedSpans: 0` with standard `partialSuccess` feedback and no duplicate
artifact/counts. A conflicting payload reusing an existing span ID is rejected
with a warning instead of overwriting prior evidence. Artifacts are stored in
the configured artifact store (local filesystem or S3) under
`otlp/<workspace>/<trial-or-run>/<trace>.atif-v2.json`.

### Mapping and coverage rules

Mapping version `spectra-otlp-mapper@1.0.0`:

- **Classification** uses semantic attributes first:
  `gen_ai.operation.name` (`chat`, `text_completion`, `generate_content`,
  `embeddings`, `execute_tool`, `invoke_agent`, `create_agent`),
  `openinference.span.kind` (`LLM`, `TOOL`, `AGENT`), model/tool/agent
  attributes (`gen_ai.request.model`, `gen_ai.tool.name`,
  `gen_ai.agent.name`), and only conservative exact span-name fallbacks
  (`execute_tool`, `tool.*`, `agent.*`). Anything else is preserved as
  **unclassified** with a visible warning and is never guessed into a model or
  tool count.
- **Source precedence / deduplication:** duplicate `(traceId, spanId)` spans
  and overlapping instrumentation sharing a provider response ID
  (`gen_ai.response.id` / `llm.response.id`) or tool call ID are deduplicated.
  Provider `gen_ai.*` semantic-convention spans take precedence over
  framework/OpenInference duplicates; ties prefer the earlier span. Distinct
  calls with distinct IDs remain distinct, and retries/failures count as
  separate model attempts.
- **Operations:** model spans become agent steps with one model call each;
  tool spans attached to a model span become actions on that step; orphan tool
  spans become tool-only steps with **zero** fabricated model calls; nested
  agent spans are retained as lineage extensions without counting model calls.
  Trace/span/parent IDs, links, scope name and operation metadata are retained
  in `com.evals.otlp` extensions.
- **Usage:** token metrics come from standard `gen_ai.usage.*` (or
  `llm.token_count.*`) attributes, including cache read/write and reasoning
  tokens. Missing usage yields `tokens: partial` or `unavailable` with partial
  subtotals; missing cost yields unavailable rather than zero.
- **Ambiguity/failures:** spans with missing trace/span/name are skipped with
  warnings; malformed JSON or invalid span/workspace scope is rejected.
  Sampled-out/empty exports return `accepted: false` and
  "no spans received (sampled out or empty export)" without failing surrounding
  scoring. `partialSuccess` from an exporter is surfaced as a warning and
  partial coverage. Missing parent references mark `parents: partial` and
  `trajectory: partial`. Missing content attributes warn that content capture
  is disabled/absent and set `messages: unavailable` while usage/tool/error
  mapping stays operational.
- **Redaction:** span content, tool arguments/outputs and error messages pass
  through Spectra's redaction rules before being persisted; usage/token count
  fields are parsed before redaction so numeric counters are preserved.

### Mandatory trace coverage gates

Release gate rules support `requiredTraceFields` (any of `trajectory`,
`events`, `model_calls`, `tools`, `tokens`, `cost`). Every candidate trial must
report at least `measured`/`reported` for each required field; missing or
`partial`/`unavailable` coverage adds an `insufficient_trace_evidence`
inconclusive reason, so a required trace with insufficient coverage can never
pass a release gate. Optional tracing can fail/export nothing without blocking
ordinary response grading when the gate does not require those fields.

## Minimal external HTTP target contract (non-Nexus sample)

Plain `http-json` targets keep working with only `{ "output": "..." }`. For
instrumented non-Nexus agents, the response may optionally include:

- `metrics`: explicitly reported counts (`modelCalls`, `inputTokens`,
  `outputTokens`, `totalTokens`, `cacheReadTokens`, `cacheWriteTokens`,
  `reasoningTokens`, `costUsd`, `costSource`). Unreported metrics remain
  unknown; the HTTP request itself is never counted as a model call.
- `atifV2`: validated structured ATIF v2 evidence:

```json
{
  "output": "Balance is 42",
  "toolCalls": [{ "id": "call-1", "name": "lookup", "arguments": { "account": "A-1" }, "result": { "balance": 42 }, "status": "ok" }],
  "metrics": { "modelCalls": 1, "inputTokens": 30, "outputTokens": 10, "totalTokens": 40, "costUsd": 0.005 },
  "atifV2": {
    "source": "native",
    "producer": "external-non-nexus-agent@1.0.0",
    "capturedAt": "2026-12-21T18:00:00.000Z",
    "runs": [
      {
        "runId": "ext-run-1",
        "sessionId": "ext-session-1",
        "documents": [
          { "format": "trajectories", "schemaVersion": "ATIF-v2.0", "ndjson": "<ATIF v2 trajectories NDJSON>" },
          { "format": "events", "schemaVersion": "ATIF-v2.0", "ndjson": "<ATIF v2 events NDJSON>" }
        ]
      }
    ]
  }
}
```

- Every document is validated against the pinned ATIF v2 schema and semantics.
  Validated trajectories recompute metrics (`modelCalls`, tools, tokens, cost)
  and take precedence over conflicting response `metrics` claims; conflicts are
  reported as warnings/losses.
- Invalid or rejected documents are omitted with warnings/losses and explicit
  coverage (`partial`/`unavailable`); no tool history is fabricated and plain
  text grading still works. Missing `atifV2` is simply an opaque HTTP target
  with unknown internal model calls.

A runnable sample server lives in `examples/non-nexus-http-agent.mjs` and the
golden payload in
`packages/targets/test/fixtures/external/atif-v2-response.json`; see the HTTP
adapter tests in `packages/targets/test/external-atif.test.ts`.

## Agno / OTLP agent integration

Agno AgentOS emits OpenTelemetry traces for agent runs, model calls and tool
executions. Point its OTLP trace exporter at the Spectra endpoint with a scoped
token, for example with OpenTelemetry environment variables:

```bash
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="http://127.0.0.1:4320/api/otlp/v1/traces"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${EVALS_SCOPE_TOKEN}"
export OTEL_SERVICE_NAME="agno-agentos"
# Run Agno AgentOS/agent with its OTLP tracing enabled and an OTLP JSON exporter.
```

Spectra's Agno ephemeral environment runner issues this short-lived scoped token per trial and
injects the `OTEL_EXPORTER_OTLP_*` values as host-local lease runtime env when the runtime container
is started; the token is never stored in leases or run evidence. Batch all spans for one agent run
into one OTLP request (or merge carefully): Spectra stores the latest converted ATIF v2 evidence per
trial scope.

Use a dedicated test agent/account and isolated notes store; confirm the stored
note independently after the run. The same ingestion path works for any
OpenTelemetry-instrumented framework (LangGraph, etc.) without Nexus.

**Live status:** verified on 2026-12-22 with a real Agno 3.3.5 AgentOS container started by
Spectra's ephemeral environment runner (`run 64ccdbbf-a9bf-4487-9b36-216b00d68e58`). The pinned
`runtimeKind=agno` profile (`multiply` via `CalculatorTools`) was deployed through `/components`, the
real `openai/gpt-4o-mini` trial computed `21 * 19 = 399`, and the runtime's OpenInference OTLP JSON
spans were accepted with the per-trial bearer token. Spectra attached the converted ATIF v2 evidence
(`model_calls: reported`, `tools: reported`, `tokens: reported`, `messages: reported`) and rendered the
4-step trajectory; the lease cleaned up with no leaked containers/volumes/networks or secret values
in evidence. The OTLP mapping and API remain covered by `packages/core/test/otlp.test.ts` and
`packages/server/test/otlp-api.test.mjs`.

```bash
pnpm build
pnpm exec vitest run \
  packages/core/test/otlp.test.ts \
  packages/server/test/otlp-api.test.mjs \
  packages/targets/test/external-atif.test.ts
```
