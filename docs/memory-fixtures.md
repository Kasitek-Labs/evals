# Synthetic memory fixtures

`suites/memory/multi-session-scenarios.json` is the versioned MEM-26 synthetic fixture set for explicit agent memory. It is offline, contains no real or synthetic customer conversations (normalized preference values and source references only), and uses a fixed fake clock (`2026-12-13T09:00:00.000Z`).

## What it contains

- **One trial per evaluation-table scenario** (`recall`, `correction`, `isolation`, `delegation`, `revocation`, `forget`, `temporary`, `concurrent-edits`, `replay`, `mixed-retrieval`).
- **Independent trial state:** each trial declares a unique `seed`, fixed `scope`, explicit actor/subject authorization `grants`, standardized clock increments and unique operation IDs. Reusing a seed or operation ID across trials is rejected.
- **Ordered actions and expectations:** every step has an action (`remember`, `correct`, `forget`, `recall`, `inspect`, `list`, `replayRemember`, `concurrentCorrect`, `temporaryRemember`, `revokeGrant`, `restoreGrant`, `restart`, `stopCleanup`, `startCleanup`, `rebuildIndex`, `mixedRetrieval`) and an `expect` block with outcome, visible logical keys, expected revisions, forbidden keys, optional receipt/job/tool-request counts and a grading label.
- **Negative controls:** every trial includes at least one `negativeControl: true` expectation with no visible keys and forbidden keys.
- **Extraction labels:** `extraction.positives` (`accept`), `extraction.negatives` (`reject`) and `extraction.conflicting` (`needs-review`, requiring at least two sourced distinct values).

## Validation and fixture target

```sh
pnpm build
pnpm validate:memory
# or validate a custom copy
node scripts/validate-memory-scenarios.mjs path/to/fixture.json --json
```

The validator rejects missing expectations, duplicate trial/step/query IDs, reused seeds/operation IDs across trials, steps or trials without negative controls, unknown actor/subject/grant references, malformed revisions, forbidden/visible key conflicts, non-distinct conflicting evidence, raw transcript-like keys and missing evaluation scenarios.

The fixture target (`runMemoryScenarioFixture` in `@kasitek/evals-core`) builds deterministic reference observations from the declared expectations and grades every trial with `gradeMemoryScenarioTrial` without a model, server or database. The grader fails on extra or missing visible keys, duplicate keys, any forbidden key in the returned set, wrong outcomes/revisions/counts, or missing step observations.

## Implementation

- Parser/validator/grader: `packages/core/src/memory-scenarios.ts`
- Tests: `packages/core/test/memory-scenarios.test.ts`
- Root script: `pnpm validate:memory` (also part of `pnpm verify`)
