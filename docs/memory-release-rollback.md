# Disabled-memory rollback instructions (MEM-29)

These instructions disable managed memory without dropping stored memory data or erasure markers. They apply to Agents-managed recall, the standalone `@kasitek/memory` package, and release rollback. They are attached to the MEM-29 evidence bundle and referenced by `rollbackInstructions` in the bundle.

## Principles

- **Disable features, not data.** Do not drop Memory schemas, tables, SQLite files, pgvector vector tables or Agents memory control-plane rows. Forward migrations are additive; roll back application code only to a build that understands the current schema version.
- **Stop new writes first.** Revoke `memory:write` / `memory:forget` grants or API keys to prevent new writes while leaving reads, admin configuration and exports available.
- **Preserve receipts and erasure markers.** Never restore a stale backup over newer live writes. Restores stay offline until the erasure journal is applied and `verifyRestore()` passes (see [`memory/docs/restore.md`](../../memory/docs/restore.md)).

## Disable managed recall in Agents

1. **Agent level (durable):** remove `memoryBindingId` from the affected `AgentVersionConfig` and deploy/publish the new version; or, for an optional binding (`outage: "omit"`, `required: false`), rely on the binding outage path so runs continue without memory. Binding resolution happens at run start and resume, so new runs and resumed runs stop receiving memory blocks.
2. **Session level (immediate):** start new sessions with `memoryTemporary: true`. The Runtime skips constructing the Memory port/policy, so no recall, write, ranking or receipt occurs even when the agent has a required binding.
3. **Block writes:** revoke `memory:write` and `memory:forget` grants/API keys, or disable those keys. Keep `memory:manage` and `memory:read` for administration and evidence export.
4. **Keep control-plane data:** do not delete stores, categories, bindings or sessions. Re-enabling memory is a deploy of the prior binding plus restoring the revoked grants; verify with the MEM-27 managed-memory suite before resuming traffic.

## Disable the standalone Memory package

1. Stop calling `createMemoryClient` or guard memory features behind a disabled feature flag; keep the configured SQLite file, PostgreSQL/pgvector schema and journal intact.
2. For pgvector, stop processing/rebuilding vector index jobs while memory is disabled; do not drop `vector_indexes`, `vector_entries` or `vector_index_jobs`. Rebuilds must never publish erased generations.
3. If an adapter is unavailable, required operations fail closed with typed `MemoryStoreUnavailableError` / `MemoryRetrievalError`; never silently switch to an unverified store or backup.

## Restore or roll back data safely

1. Stop traffic to the affected store and take a verified backup of both Agents state and the configured Memory backend if a restore is required.
2. Export the erasure journal independently of backups. Restore backups only into a disposable/offline schema, apply the journal twice (replay must be idempotent), then require `verifyRestore()` to report `verified: true`, `remainingValues: 0` (and `remainingVectors: 0` for pgvector) and a clean canary scan before reopening reads.
3. If the disabled state must be rolled back, restore traffic only after the memory feature flag/binding is re-enabled and health checks pass. Never restore stale pre-forget data over live writes.
