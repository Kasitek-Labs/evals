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


## MEM-27 managed recall through Agents

`ManagedMemoryAgentDriver` in `packages/targets/src/agent-memory.ts` drives the same fixture against a live KasiTek Agents server using only public HTTP APIs: store/category setup (`/v1/memory/stores`, `/v1/memory/categories`), records/recall (`/v1/memory/records`, `/v1/memory/recall`), temporary sessions (`/v1/sessions`, messages and run polling through `/v1/runs/{id}`), activity checks (`/v1/memory/activity`) and the public control hooks needed for grant revocation, cleanup pause/resume and index rebuild. `AgentServerTargetAdapter` exposes a single trial through `runMemoryTrial`; `runManagedMemoryAgentSuite` in `@kasitek/evals-core` wraps the driver with validation, leak checks, grading and separate answer-quality scoring.

```ts
const driver = new ManagedMemoryAgentDriver({
  baseUrl: process.env.AGENTS_URL!,
  apiKey: process.env.AGENTS_ADMIN_KEY!,
  actorApiKeys: { dispatch: process.env.AGENTS_DISPATCH_KEY! },
  temporaryAgentId: process.env.AGENTS_TEMPORARY_AGENT_ID!,
  // Map synthetic fixture scopes and actors to concrete Agents scope/credentials.
  resolveRequestContext: ({ scope }) => ({
    headers: {
      "x-workspace-tenant-id": scopeTenantId(scope.tenantId),
      "x-project-id": scopeProjectId(scope.projectId),
      "x-environment-id": scopeEnvironmentId(scope.environment),
    },
  }),
  hooks: {
    onActorAccessChange: (actor, allowed) => setSyntheticActorGrant(actor, allowed),
  },
});
const summary = await runManagedMemoryAgentSuite(driver, fixture, {
  gradeAnswer: gradeModelAnswerSeparately,
});
if (!summary.passed) process.exitCode = 1;
```

`runManagedMemoryAgentSuite` also injects `fixture.subjects` into the driver so subject aliases resolve without duplicating them in driver options; standalone `runMemoryTrial` callers can pass `subjects: fixture.subjects`.

### Evidence and answer quality

- **Two channels:** retrieval grading inspects only key/revision observations and safe opaque revision IDs (`revisionIds`) captured for every visible retrieval step. Model answer quality is supplied separately through `gradeAnswer` and reported under `answerQuality`; a plausible answer cannot hide wrong-subject, stale or duplicate retrieval, and an answer-quality failure cannot hide a retrieval pass.
- **Fail-closed:** missing step observations, missing or unsafe revision IDs for visible keys, missing separate answer-quality evidence and driver/execution errors all fail the trial.
- **Redaction:** the suite auto-derives raw fixture values from scenario writes and adds the configured API keys/actor keys to the forbidden-secret list. Any leak in evidence or an answer rationale fails with `evidenceLeaks`; credential-shaped values (`Bearer …`, `sk-…`, `ghp_…`, `AKIA…`) are also rejected.
- **Pinned-stack verification:** `packages/targets/test/agent-memory.test.ts` drives all ten fixture trials through the injected public HTTP surface and covers seeded wrong-subject, stale and duplicate retrieval faults, scope-header isolation, hook-driven revocation/cleanup, temporary sessions and the adapter entry point. `packages/core/test/memory-scenarios.test.ts` covers the MEM-27 grader and suite orchestration directly, including missing evidence, revision IDs, execution errors, leak checks and separate answer-quality scoring.

### Implementation

- Driver: `packages/targets/src/agent-memory.ts`
- Adapter integration: `packages/targets/src/agent-server.ts` (`runMemoryTrial`)
- Grader and suite runner: `packages/core/src/memory-scenarios.ts` (`gradeManagedMemoryTrial`, `runManagedMemoryAgentSuite`)
- Tests: `packages/targets/test/agent-memory.test.ts`, `packages/core/test/memory-scenarios.test.ts`
