# ATIF v2.0 pinned schemas

Pinned reference artifacts from [`harbor-framework/atif`](https://github.com/harbor-framework/atif),
commit `8fae085020bd737a3fc712cfbcae032cb8433c49` (ATIF v2.0, released
2026-12-18), licensed under Apache-2.0:

- `atif-record.schema.json` — NDJSON `AtifRecord` envelope schema (JSON Schema 2020-12)
- `common-defs.schema.json` — shared content, metric, metadata and approval definitions
- `canonical-actions.schema.json` — canonical action definitions
- `examples/session.atif-e.jsonl` — official event-stream fixture
- `examples/session.atif.jsonl` — official consolidated trajectory fixture

## Conformance policy

- Spectra validates `.atif-e.jsonl` and `.atif.jsonl` records against these
  pinned schemas before persisting or importing them as ATIF v2 evidence.
- `ATIF-v1.8` remains the legacy in-repo format; v1.8 readers, diffing and
  bundles continue to read immutable historical artifacts. Cross-major
  conversion is explicit and does not rewrite historical baselines.
- The validator compiles embedded JS schema objects in
  `src/atif-v2-schemas.ts`; a test verifies they match these files. Upgrading
  the pin requires updating the schemas, fixtures, embedded objects and
  validator tests in the same change, and recording the upstream commit and
  any migration notes in `CHANGELOG.md`.
- The spec is an external reference only; Spectra does not depend on the Harbor
  runner or a hosted tracing service.
