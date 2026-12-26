# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- ATIF v2.0 trajectory evidence: pinned `harbor-framework/atif` v2.0 schemas/fixtures (`8fae085`, Apache-2.0) shipped in `@kasitek/evals-contracts`, TypeScript types/parsing/projection, and JSON Schema 2020-12 + semantic validation with line-numbered issues.
- Native Nexus capture in `AgentServerTargetAdapter`: validates and stores `/v1/runs/:id/trajectory?format=atif-v2` and `atif-v2-events` documents, records warnings/losses/field coverage, and writes per-trial ATIF v2 documents plus a versioned capture manifest (checksums, byte counts, correlation IDs, redaction context, finalization state) into bundles.
- `TrialExecution.atifV2` evidence and optional metric fields (`cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `costSource`); run/task summaries expose `metricCoverage` observed-vs-eligible trial denominators and omit unknown metrics instead of fabricating defaults.
- Documentation for the pinned ATIF v2 conformance policy, counting matrix, capability matrix, bundle layout and upgrade process in `docs/trajectory-evidence.md`.
- OTLP HTTP JSON trace ingestion (`POST /api/otlp/scopes` + `POST /api/otlp/v1/traces`): HMAC-signed short-lived workspace/trial scope tokens, cross-trial rejection, payload/span bounds, replay/conflict deduplication, partial-success/disabled-content/incomplete-parent coverage handling, span-to-ATIF-v2 mapping with parent/link lineage and artifact persistence; see `docs/otlp-ingestion.md`.
- Validated external ATIF v2 import in `http-json` responses (`atifV2`) with metric recomputation/conflict warnings, partial/missing telemetry reporting, golden response fixture and a non-Nexus sample agent (`examples/non-nexus-http-agent.mjs`); plain response-only HTTP evaluation remains functional.
- Release gate `requiredTraceFields` so required trace fields with partial/unavailable coverage return `insufficient_trace_evidence` instead of passing.
- Common ATIF v1.8/v2 trajectory view and `diffTrialExecutions` (`evals diff`): projects validated v2 evidence with event references, source format/kind, converter version, losses/warnings and total-work metrics, compares historical v1.8 with v2 on the common subset, treats same-step parallel call reordering as equal, and falls back to immutable legacy evidence when v2 evidence is invalid.
- `transcript_limits` `maxModelCalls` plus missing-evidence failures for model/token/cost limits; release gate rules for model-call, tool-call and token budgets, increase percentages and `minTrialsPerCase`, with unknown evidence returning inconclusive and an `examples/trajectory-gates.mjs` over-call blocking example.
- Independent per-assertion verifier results (`TrialResult.verifications`, `verificationSummary`, `VerifierAssertionResult`) with verifier version/spec digest, expected condition, observed condition, timestamp, immutable evidence references, error categories separating failed assertions from permission failures, interruption, unavailable evidence and verifier errors, plus offline `regradeTrialEvidence`/recording regrade evidence carrying fresh verifications; see `docs/verification-and-reliability.md`.
- Repeated-trial reliability summaries (`TaskSummary.reliability`) with pass frequency, flakiness, failure distribution, latency and observed cost/token/model-call variance; retries of one logical `trialId` are collapsed in summaries and release gates so they never inflate sample counts or `minTrialsPerCase` coverage.
- Dedicated Codex (`codex-cli 0.179.0` rollout JSONL) and OpenCode (`2.6.3` `run --format json`) native parsers in `@kasitek/evals-targets`: isolated runtime state directories, tool/action correlation, inclusive token/cache/reasoning normalization, resumed-session snapshots with usage deltas and unknown-attribution handling, sanitized compatibility fixtures, coverage warnings for unknown events/incomplete steps, and deterministic ATIF v2 event/trajectory documents; see `docs/runtime-adapters.md`.

- Agent profile lifecycle: draft/publish immutable revisions, diff/restore, duplicate, archive/unarchive, suite attachment, organization tags, affected-plan lookup, deploy preflight and conflict-aware import policy.
- Controlled comparison manifests (`RunControlManifest`): workspace/subject/axis/plan/profile/suite/case/grader/fixture/model/sampling/policy/build fingerprinting for platform-release and agent-change axes.
- Scoped baseline resolver, initial approval, reviewed promotion, rollback and audit history keyed by controlled-input fingerprint with optimistic concurrency guards.
- Saved/versioned regression plans with matrix preview, quick-smoke/full-release/memory-runtime-tools/model-change/nightly presets, export/import, duplicate and archive; isolated plan execution with attempts, cancellation, resume, targeted reruns, idempotency keys, infra retries and spend limits.
- Pass/Fail/Inconclusive gate verdicts with coverage, unavailable-evidence separation, mandatory/critical cases, cost/latency budgets and flaky confirmation; regression triage queue with audited transitions.
- Wired console pages for Profiles, Regression plans, controlled Compare and Triage; additive release API routes; CLI verbs for profile lifecycle, plans, gates, triage and scoped baselines.
- Ten synthetic reference profiles and suites with fixture policies, negative controls, CI examples and `docs/regression-plans.md`.
- Stored agent profiles with portable bundles: profiles and deployment history in `EvalStore` (SQLite/Postgres), knowledge-base documents in the artifact store by content hash, folder/zip bundle import/export with checksum and secret-value guards, and idempotent migration of workspace `profiles/` files.
- Manual agent-profile builder in the UI (basics, tools and credential slots, knowledge uploads, limits/session policy, feature requirements) with live validation.
- Credential-aware profile deploys: preflight checklist (server features, tool refs, credential slots, documents), deploy-time secret prompts that are never persisted, deployment records with drift detection, and deployment audit in the UI and `evals profile deployments`.

### Changed
- Release packaging and publishing now include `@kasitek/evals-host` in dependency order, validate the explicit public package inventory, aligned versions, release tag, internal workspace dependencies and dated changelog entry, reuse one verified tarball/checksum artifact for npm and GitHub Releases, and distinguish confirmed published versions from registry errors; see `docs/releasing.md`.
- Removed inferred model-call counts: deterministic fixtures report `0` actual calls, opaque HTTP targets leave unreported `modelCalls` unknown, and `agent-server`/CLI/runtime adapters only count reported model events or native ATIF v2 metrics. Unknown tokens/cost are no longer coerced to zero; cost budget gates return `inconclusive` when required cost evidence is missing.
- `CodexRuntimeAdapter` now invokes current `codex exec` flags (`--json --skip-git-repo-check --cd -o`) with isolated `CODEX_HOME`, supports resuming a session id/`--last`, and `OpenCodeRuntimeAdapter` invokes `opencode run --format json --thinking` with isolated XDG/HOME state; legacy shared simplified stdout streams remain accepted as a compatibility fallback for custom protocols.
- The standalone server is now headless: `@kasitek/evals-ui` / `packages/ui` was extracted into `@kasitek/evals-server` (`packages/server`) with typed exports, `evals serve` replaces `evals ui`, and all HTML/static/SPA routes were removed (non-API paths return JSON 404).
- API capability discovery (`GET /api/capabilities`), `x-evals-api-version` response header, optional CORS allowlist (`EVALS_CORS_ORIGINS`) for browser-direct hosted frontend connections, and `EVALS_API_TOKEN` (legacy `EVALS_UI_TOKEN` still accepted).

### Removed
- Bundled browser console (`packages/ui/public`), `evals ui` launch command, and `@kasitek/evals-ui` package artifact.

## [0.2.0] - 2026-12-10

### Added
- Local-first run history: SQLite `EvalStore`, local `ArtifactStore`, idempotent `evals db import`, provenance hashes, grader dimensions, deterministic failure buckets, run budget guards, and baseline promotion (`evals baseline set/show/history`).
- Transition-based regression reports with Wilson confidence intervals, exact Fisher tests, provenance diffs, comparability warnings, dimension deltas, failure-bucket shifts, and `infra_error` exclusion.
- Regression triage (`evals regressions list/update`), higher-trial confirmation (`evals confirm`), human annotations (`evals annotate`), and eval hygiene (`evals hygiene`).
- ATIF-v1.8 trace diff (`evals diff`) with LCS-aligned tool sequences, argument and observation changes, first divergence, metric deltas, and benign-alternate-path versus behavioral-regression classification.
- Standalone `@kasitek/evals-ui` package: global `evals ui`, `evals init` workspace scaffolding, packaged/public assets separated from the data directory, SQLite auto-import, and baseline, trend, hygiene, regression, annotation, experiment, compare, trace-diff, and confirmation endpoints.
- UI profile overview with baseline transitions, failure buckets, flaky-task warnings, and dimension trends; releases baseline badges, experiment filters, and baseline promotion; trial review labels; and a compare report with triage and side-by-side ATIF trace diff.
- Production failure capture: `evals capture` fetches a session/run from a connected agent server, redacts secrets and PII, writes a validated `TaskSpec` with starter graders and a sanitized ATIF reference, and saves it into a regression suite. The UI can capture sessions and turn failed trials into regression cases.
- Self-hosted storage: `PostgresEvalStore` and `S3ArtifactStore` activate from environment variables with the same interfaces/migrations as SQLite/filesystem, plus content-addressed dataset registration and dataset/artifact APIs.
- Hosted UI auth (`EVALS_UI_TOKEN`), Dockerfile, and Docker Compose stack for UI + Postgres + SeaweedFS.
- `evals run` flags `--max-cost-usd`, `--experiment`, `--tag-run`, `--db`, and `--no-db`.

### Changed
- `evals run` now persists runs to `.runtime/evals.db` and copies bundles to `results/runs/<runId>/` by default. Existing bundles import without being rewritten.

## [0.1.0] - 2026-12-08

### Added
- First public open-source release under Apache-2.0 (`Kasitek-Labs/evals`).
- Standalone evaluation harness workspace (`@kasitek/evals-contracts`, `@kasitek/evals-core`, `@kasitek/evals-environments`, `@kasitek/evals-targets`, `@kasitek/evals-cli`) with portable evidence bundles, regression suites, and local inspection UI.
- Automated CI and tag-triggered release workflow with workspace tarballs, SHA-256 checksums, and topological npm publishing.

[Unreleased]: https://github.com/Kasitek-Labs/evals/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/Kasitek-Labs/evals/releases/tag/v0.2.0
[0.1.0]: https://github.com/Kasitek-Labs/evals/releases/tag/v0.1.0
