# Explicit-memory release evidence and gate (MEM-29)

`evidence/memory-release/evidence.json` is the machine-readable MEM-29 release evidence bundle for `@kasitek/memory@0.1.0` and its Agents managed-recall integration. `gate-summary.json` is the generated pass/fail summary. The gate implementation lives in `packages/core/src/memory-release-evidence.ts` and the CLI wrapper in `scripts/validate-memory-release-evidence.mjs`.

## Commands

```sh
pnpm build
pnpm validate:memory-release
# or write the summary explicitly
node scripts/validate-memory-release-evidence.mjs \
  evidence/memory-release/evidence.json \
  --summary-out evidence/memory-release/gate-summary.json
```

The validator exits non-zero when the release gate fails. The current checked-in bundle includes the MEM-38 real-provider evaluation report and **passes the gate**: deterministic checks and model-quality checks both pass, including all predeclared real-provider gates and failure-mode replays. Registry publication (MEM-39) remains an external gate pending explicit approval and npm authentication.

The real-provider report (`provider-quality-openrouter.json`) was produced through OpenRouter's embeddings endpoint with `openai/text-embedding-3-small` (1536 dimensions, $0.02/M tokens): semantic/hybrid paraphrase recall 0.25 versus lexical 0, micro-recall 0.625 versus 0.5, precision 1.0, zero no-match false positives, zero unauthorized/stale/forgotten inclusions, zero failures/degraded reads, and all six failure-mode replays passed. DeepSeek V4.1 Flash is a chat-only model on OpenRouter and does not support the embeddings endpoint, so it cannot serve as an embedding provider.

## Gate behavior (fail-closed)

The gate blocks release when any required result or evidence item is missing, malformed or failed, including:

- any of the ten MEM-27 managed-recall/recovery trials (`trial-recall` … `trial-mixed-retrieval`) missing or failed;
- an injected denial failure / unauthorized access, stale recall, duplicate active value or forgotten value — including when a case still claims `status: "passed"`;
- a missing or failed failure-matrix row (`unauthorized-access`, `stale-recall`, `duplicate-active-value`, `forgotten-value`, `provider-unavailable`, `revoked-permission`, `delayed-index-update`, `cross-tenant-isolation`);
- missing SQLite or PostgreSQL restore drill evidence, non-idempotent journal replay, residual values/vectors or a dirty canary scan;
- missing MEM-21A migration/boundary evidence, mismatched agents pinned artifact or release archive integrity, or a missing/incomplete cross-surface correction/forget trace;
- a missing provider-free clean-install check (reference, SQLite, PostgreSQL; pgvector if provided) or a dependency on Runtime/Agents;
- lexical embedding calls, semantic/hybrid paraphrase recall not beating lexical, no-match false positives at k=3, or unauthorized semantic/hybrid inclusions;
- missing real-provider quality evidence or a real-provider report with no-match false positives, unauthorized/stale/forgotten inclusions;
- missing SDK/UI parity checks, missing benchmark scale (1k/10k/100k) or query failures/false positives, an unsupported latency commitment without a baseline reference, missing known limitations or rollback instructions that drop data.

The gate summary keeps **deterministic** results and **model quality** separate: the checked-in summary reports both `deterministic.passed: true` and `modelQuality.passed: true`. Synthetic tests verify that a blocked real-provider section fails model quality while leaving deterministic checks passing, and that removing any deterministic case or injecting a denial failure blocks the deterministic section (`packages/core/test/memory-release-evidence.test.ts`).

## Bundle contents

- `evidence.json` — structured evidence (versions, migration level, fixture versions, grant matrix, artifact digests, migration/boundary checks, cross-surface trace, restore drills, provider-free install, pgvector quality, deterministic cases, failure matrix, SDK/UI parity, benchmark summary, latency policy, known limitations, rollback reference).
- `gate-summary.json` — machine-readable gate result (`decision: "pass"`; regenerate after any evidence change).
- `provider-quality-openrouter.json` — MEM-38 real-provider retrieval-quality report through OpenRouter `openai/text-embedding-3-small`, including per-case revision IDs, gates, failures/degraded-read separation, embedding cost and failure-mode replays.
- `benchmarks/baseline-{1000,10000,100000}.json` — archived MEM-28 benchmark manifests; their SHA-256 digests are recorded in `evidence.json`. The full matrix has 198,000 measured attempts, zero failures/timeouts/duplicates/empty-expected false positives, and descriptive (not SLO-committed) latency observations.
- `mem27-cases.json` — MEM-27 ten-trial managed-recall result from the public-API Agents driver + `runManagedMemoryAgentSuite`.
- `cross-surface-trace.json` — sanitized Agents API + SDK remember/correct/stale-conflict/recall/forget/replay-after-forget trace.
- `restore-{sqlite,postgres,pgvector}.json` — offline restore drill records (checkpoint, applied markers, idempotent replay, `verified`, `remainingValues: 0`, canary scan, operator).
- `provider-free-install.json` — clean offline `npm install` of the tested `kasitek-memory-0.1.0.tgz` archive with reference/SQLite/PostgreSQL/pgvector examples passing without Runtime or Agents. The tested archive SHA-256 (`97da8854…ef2aa`) matches `agents/vendor/kasitek-memory-0.1.0.tgz`; the archive used for the clean install is kept at `/tmp/opencode/mem29-release/kasitek-memory-0.1.0.tgz` during the session, with integrity `sha512-wqfKYJB8FmI8Qg1p7hrzUDg/TpKlGDpOklQCfxfIaN+LQpDXVjQBIZPfdrXhzfteFy3u72vdSKw7GPSkLsZkag==`.
- `retrieval-quality.json` — deterministic MEM-38 fixture metrics (4 tests passed; lexical paraphrase recall 0, semantic/hybrid 1.0, zero no-match false positives/unauthorized inclusions, lexical zero embedding calls).

## MEM-39 registry preparation

`@kasitek/memory@0.1.0` packing and clean-consumer verification are complete (see `provider-free-install.json`); registry publication remains an external gate that requires explicit approval and npm authentication. Publish the tested archive (`npm publish <tested-archive> --access public`) so the registry artifact matches the recorded archive integrity; then update this bundle with registry verification evidence and rerun the gate. Last compatible version: none (first release).

## Disabled-memory rollback

Rollback instructions are attached at [`docs/memory-release-rollback.md`](memory-release-rollback.md) and referenced by `rollbackInstructions.document` in the bundle. They disable managed recall, block writes and preserve data, schemas, receipts and erasure markers without dropping tables or restoring stale backups over live writes.
