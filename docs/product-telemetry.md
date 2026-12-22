# Anonymous product telemetry

KasiTek products send optional, privacy-first anonymous product telemetry so maintainers can understand release adoption, feature usage, performance, and crash diagnostics. This system is separate from agent execution observability (ATIF trajectories, OpenTelemetry/OTLP traces and evaluation evidence) and must never share its endpoint, storage or consent setting.

## Status: client foundation, ingestion pending

The shared contract and client are in place. Ingestion is not deployed yet: the client has **no default endpoint** and performs **zero outbound requests** unless `KASITEK_TELEMETRY_ENDPOINT` (or the client `endpoint` option) is explicitly configured. Debug mode can audit payloads locally without sending them.

## What may be sent (strict allowlist)

Top-level fields: `schemaVersion` (`"1"`), `event` (lowercase coarse name matching `[a-z][a-z0-9_.-]{0,63}`), `installId` (random UUID generated locally per installation), `product` (`agent-server` | `evals-cli` | `spectra-api` | `nexus-api`), `version`, `runtime` (`os`, `arch`, `nodeVersion`), `deployment` (`managed` | `self-hosted` | `local` | `docker`) and `properties`.

Allowed `properties` (unknown keys and out-of-enum values are stripped):

### Coarse enums & feature flags
- `adapter`: `nexus`, `codex`, `opencode`, `agno`, `http`, `fixture`, `agent-server`, `http-json`, `cli-process`, `model-direct`, `other`
- `db`: `sqlite`, `postgres`, `memory`, `none`
- `authMode`: `ory`, `oidc`, `api-key`, `local`, `none`
- `command`: `run`, `serve`, `validate`, `inspect`, `replay`, `diff`, `plan`, `gate`, `profile`, `suite`, `target`, `export`, `import`, `capture`, `other`
- `trialCountBucket`: `0`, `1-5`, `6-20`, `21-100`, `100+`
- `toolCountBucket`: `0`, `1-5`, `6-20`, `21+`
- `caseCountBucket`: `0`, `1-5`, `6-20`, `21-100`, `100+`
- `repeatCountBucket`: `1`, `2-3`, `4-10`, `11+`
- `durationBucket`: `<1s`, `1-5s`, `5-30s`, `30s-2m`, `2m+`
- `providerType`: `openai`, `anthropic`, `openrouter`, `google`, `azure`, `ollama`, `openai-compatible`, `none`, `other`
- `modelFamily`: `gpt-4`, `gpt-5`, `o-series`, `claude-3`, `claude-4`, `gemini-2`, `gemini-3`, `llama`, `deepseek`, `qwen`, `mistral`, `local`, `custom`, `other`
- `ciProvider`: `github-actions`, `gitlab-ci`, `circleci`, `buildkite`, `jenkins`, `azure-pipelines`, `other`, `none`
- `verdict`: `passing`, `failing`, `inconclusive`, `error`
- `success`: boolean
- `errorCode`: `invalid_input`, `configuration`, `network`, `timeout`, `provider`, `auth`, `rate_limit`, `unavailable`, `internal`, `unknown`
- `errorStage`: `startup`, `config`, `adapter`, `model`, `tool`, `verifier`, `gate`, `db`, `network`, `unknown`
- Feature flags (booleans): `usesMcp`, `usesApprovals`, `usesAtifV2`, `usesOtlp`, `usesGates`, `usesPrivateRunner`, `usesStreaming`

### Usage totals (numeric, optional)
- `inputTokens`: non-negative integer
- `outputTokens`: non-negative integer
- `totalTokens`: non-negative integer
- `costUsd`: non-negative finite number (rounded to 6 decimal places)

### Scrubbed error diagnostics (optional)
- `errorName`: safe error type identifier (e.g. `TypeError`)
- `errorMessage`: truncated (<=300 chars) and scrubbed
- `errorStack`: truncated (<=12 lines / 1500 chars) and scrubbed

Before any `errorMessage` or `errorStack` leaves the process, the contract sanitizer automatically redacts Bearer tokens, JWTs, API key prefixes, `key=value` secrets, URLs (including hostnames/credentials/query strings), emails, and IPv4 addresses, and normalizes local filesystem paths to package-relative paths or `<path>/<basename>`.

Never collected: prompts, model outputs, tool arguments/results, agent/profile/workspace names, raw local file paths, repository URLs, API keys/tokens, emails, account/workspace IDs, hostnames, raw IP addresses or any customer content.

## Opt-out and precedence

Opt-out is immediate and requires no account:

1. `DO_NOT_TRACK=1|true|yes|on` always disables telemetry.
2. `KASITEK_TELEMETRY=0|false|off|no` disables telemetry.
3. `CI=true|1|yes|on` disables telemetry by default; set `KASITEK_TELEMETRY_ALLOW_CI=1` to explicitly allow it in CI.
4. Local state config `telemetry: false` disables telemetry (unless `KASITEK_TELEMETRY=1|true|on|yes` explicitly enables it, still subject to `DO_NOT_TRACK`/CI above).
5. Otherwise telemetry is enabled when an ingestion endpoint is configured.

State defaults to the OS user state directory (`$XDG_STATE_HOME/kasitek/telemetry-state.json`, `~/.local/state/kasitek/telemetry-state.json`, macOS Application Support or Windows LocalAppData), or `KASITEK_TELEMETRY_STATE_DIR` / `KASITEK_TELEMETRY_STATE_PATH`. The file stores only the random `installId`, optional local `telemetry` opt-out flag and `noticeShown` boolean.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `KASITEK_TELEMETRY_ENDPOINT` | Explicit ingestion URL; unset means no requests are sent. |
| `KASITEK_TELEMETRY=0` | Hard opt-out. |
| `DO_NOT_TRACK=1` | Standard unconditional opt-out. |
| `CI=true` | Disabled by default in CI unless `KASITEK_TELEMETRY_ALLOW_CI=1`. |
| `KASITEK_TELEMETRY_ALLOW_CI=1` | Allow telemetry in CI when otherwise enabled. |
| `KASITEK_TELEMETRY_DEBUG=1` | Print the exact sanitized payload to stderr and do not send it. |
| `KASITEK_TELEMETRY_STATE_PATH` | Override the local state/config file path. |

## Client behavior

- Fire-and-forget `POST` with `content-type: application/json`; default timeout 1.5s; no retries, no queue, no disk spool. Network failures, non-2xx responses, redirects and timeouts are silent and never throw or block startup/shutdown.
- `maybePrintNotice()` prints a one-time first-run disclosure when telemetry is active and an endpoint/debug mode is configured, including the exact opt-out commands.
- Strict allowlist sanitization and error scrubbing run in the contract before any payload is written or sent.

## Example

```ts
import { ProductTelemetryClient, sanitizeTelemetryError } from "@kasitek/evals-core";

const telemetry = new ProductTelemetryClient({
  product: "evals-cli",
  version: "0.2.0",
  deployment: "local",
  env: process.env,
});
await telemetry.maybePrintNotice();
void telemetry.emit("eval.run.completed", {
  adapter: "nexus",
  modelFamily: "claude-4",
  trialCountBucket: "1-5",
  durationBucket: "5-30s",
  usesAtifV2: true,
  inputTokens: 1200,
  outputTokens: 340,
  totalTokens: 1540,
  costUsd: 0.0042,
  verdict: "passing",
  success: true,
});
```
