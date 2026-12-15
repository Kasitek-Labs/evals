# Embeddable SDK and extension surface

The evaluation engine is embeddable without a server: a host compiles a
frozen plan, executes trials against its own target/environment primitives,
and grades with deterministic graders or a host-authorized rubric judge.
`examples/embeddable-sdk.mjs` is a runnable packed-style consumer (build
`@kasitek/evals-core`, then `node examples/embeddable-sdk.mjs`).

## Extension points (host-supplied, never suite-supplied)

| Surface | Host provides | Suite may reference |
| --- | --- | --- |
| Target adapter | `TargetAdapter` implementation (`runTrial`, optional reference handling) | target id only |
| Environment | `EnvironmentResolver` (prepare/snapshot/teardown) | environment kind only |
| Graders | `graderRegistry` entries `{id, revision?, spec}` at compile time | `graderRefs: [{id, revision?, digest?}]` |
| Rubric judge | `rubricJudge` provider + qualification record | rubric grader specs (data) |
| Evidence/artifacts | `EvidenceSink` / artifact store | — |
| Budget | `TrialBudgetCheck` (incl. `ReservingBudgetCheck`, EVL-23) | budget limits (data) |
| Worker transport | `WorkerTransport` (EVL-24) | opaque attempt references only |

Registration is **outside untrusted suite content**: suites name graders,
datasets and targets by ID/revision/digest; executable code, plugin loads
and host credentials can never arrive through a suite file. Unknown plugin
IDs fail compilation closed (`DANGLING_GRADER_REF`), revision/digest
mismatches block planning, and the managed remote worker accepts only
opaque assignment references (planId + trial key), resolving plans from its
own registry.

## Capability table

Required capabilities are negotiated at compile time (`negotiateCapabilities`);
required-but-unsupported capabilities are blockers, optional ones degrade to
warnings. A dry run is available in the standalone UI (`POST /api/targets/preview`).

| Capability | Required by | Remedy when missing |
| --- | --- | --- |
| `transcript` | `text` graders scoped to all assistant messages | Scope grader to final message or use a transcript-exposing target |
| `toolCalls` | `tool_calls` graders; `transcript_limits.maxToolCalls` | Expose tool calls or mark grader optional |
| `multiTurn` | multi-turn tasks | Split into single-turn cases |
| `mcpEndpoint` | `mock-mcp` task environments | Change environment kind |
| `approvals` | `approval_behavior` graders | Expose approval waits or mark optional |
| `cost` | `transcript_limits.maxCostUsd` | Report cost or remove the limit |
| `judge` | `llm_rubric` graders | Configure a qualified rubric judge |
| `outcomeState` | `outcome_state` / `effect_receipts` graders | Use mock-http/mock-mcp/temp-dir or expose outcome state |

## Compatibility policy

- **Plan schema** is versioned (`schemaVersion: "1.0"`). Frozen plan digests
  (`frozenPlanDigest`) identify exactly what ran; identical inputs produce
  identical digests across hosts.
- **Evidence bundles** (portable reports, EVL-21) remain readable across
  minor versions; unknown future fields are ignored by readers, and
  incomplete/invalid bundles never produce a green verdict.
- **Worker protocol** (EVL-22/24) versions by attempt/lease semantics, not
  payloads: assignment references are opaque IDs, so standalone and embedded
  hosts interoperate without shared schemas beyond `TrialKey`.
- **Breaking changes** require a new plan schema version and a migration
  note in the release; downgrading the engine replays old bundles read-only
  (see EVL-25 compatibility evidence for the tested matrix).
- Extensions registered in code (adapters, graders, judges) are part of the
  host application's dependency set and follow its release cadence; the
  engine never loads code from suite or bundle content.
