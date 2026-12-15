# Compatibility evidence and support matrix

Standalone and embedded hosts execute the same frozen plans through the
same engine (`packages/core/src/engine.ts`). This matrix records what is
supported where, based on the compatibility evidence in
`packages/core/test/compatibility-evidence.test.ts` (EVL-25).

## Support matrix

| Capability | CLI standalone (`evals run`) | Local UI (standalone cockpit) | Injected embedded host | Remote worker (EVL-24) |
| --- | --- | --- | --- | --- |
| Compile frozen plan | ✓ | ✓ (plan preview) | ✓ | plan resolved by ID |
| Execute trials | ✓ | ✓ | ✓ | ✓ (leased steps) |
| Deterministic graders | ✓ | ✓ | ✓ | ✓ |
| Rubric judge (qualified) | ✓ | host-configured | host-supplied | host-supplied on worker |
| Outcome observations | target-dependent | target-dependent | host environment | worker environment |
| Cancellation | admission stops, summary `cancelled` | admission stops | AbortSignal | admission closed + uncertain-outcome guard |
| Portable report / CI verdict | ✓ | ✓ (compare views) | ✓ (library call) | receipts w/ digests |
| Evidence gate (Agents) | via `report --evidence-out` | via CLI handoff | direct submission builder | receipt digests |

Deterministic outcomes (per-trial status/pass/score) and plan digests are
identical across the injected, worker-adapter and standalone-runner hosts
for the same frozen suite — verified by the compatibility evidence test,
which runs all three against one suite and compares outcomes trial-by-trial.

## Independence guarantees

- **No Agents required:** `@kasitek/evals-core` has no Agents dependencies;
  the embeddable example runs in a clean directory from the packed entry
  point alone (EVL-27).
- **No standalone server required:** an injected `TrialHost` executes,
  grades and cancels trials in-process (EVL-27 example, compatibility test).
- **No engine service required:** the remote worker contract runs against
  an in-process reference worker; a real deployment only swaps the
  transport (EVL-24 example).

## Upgrade and rollback

- Suites are plain YAML/JSON files on disk; upgrading or downgrading the
  engine never rewrites them. The suite snapshot embedded in each evidence
  bundle round-trips byte-identical content (`RunBundleReader.suite()`),
  and `suiteHash` is stable across versions for unchanged input.
- Evidence bundles are immutable once finalized (commit marker + checksums).
  Readers tolerate unknown fields, so newer bundles remain inspectable by
  older readers for their summary/trials; verification failures are
  reported, never silently green.
- Incomplete or cancelled runs never produce a passing portable verdict:
  coverage/eligibility gates (EVL-13/21) map them to `incomplete` /
  `cancelled` / `invalid` with non-zero CI exit codes.

## Migration notes

- Plan schema is `1.0`; a future breaking plan change ships as `2.0` with
  dual-read support for `1.0` bundles during one minor cycle.
- Worker protocol fields (attemptId, leaseEpoch, cursors) are additive;
  older workers reject unknown assignment fields rather than guessing.
- Capability negotiation (EVL-07) is the admission contract: new target
  capabilities are additive booleans with remedies; a target that cannot
  satisfy a required capability is blocked at compile time on every host.
