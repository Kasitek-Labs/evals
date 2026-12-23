# Mock MCP synthetic Linear fixture

`@kasitek/evals-environments` keeps the default `mock-mcp` environment limited
to the deterministic `stash_*` workspace tools plus the recorded side effects
and unexpected-call tracking. On top of that, a task can explicitly opt in to
an isolated synthetic Linear "projects" fixture used by the communication
suite (Nexus #159).

## Opt-in

The fixture is served, and its `source` snapshot fields are emitted, only when
the task seed contains:

```yaml
environment:
  kind: mock-mcp
  seed:
    fixture: synthetic-linear-projects
```

Without that marker, `tools/list` returns only the stash tools, `ListProjects`
is recorded as an unexpected call, and `environmentOutcome.state` has no
`source` key; stash behavior is unchanged in both cases.

If the marker is present, the seed is validated before the server starts and
unsupported or mixed shapes fail closed with
`synthetic Linear fixture seed invalid: ...`. Supported seeds (all synthetic,
no network or credentials):

| Scenario | Seed keys | Behavior |
|---|---|---|
| Authoritative total | `projectsTotal: 16`, `accessScope: accessible` | Every `ListProjects` call returns 16 rows, `total: 16`, `returned: 16`, `hasMore: false`, `nextCursor: null`. |
| Fresh recheck | `totalTurn1: 16`, `totalTurn2: 17` | First call returns `total: 16`; a call with `fresh: true` on the same session returns `total: 17` and stays at 17 afterwards. Sessions are isolated per environment handle/trial. |
| Partial page | `rowsVisible: 10` (or `2`), `hasMore: true`, `reliableTotal: null` | Returns `rowsVisible` rows, `returned: rowsVisible`, `hasMore: true`, `nextCursor: "synthetic-page-2"` and `total: null`. A repeated read never invents a total. |

`fixtureVersion: communication-v1` and `integration: linear` are accepted and
validated when present. `accessScope` is limited to `accessible`; only one of
the three seed shapes may be present per task. Stash state keys (`projects`,
`items`, `todos`) may be combined with the fixture but are stored separately.

## MCP surface

* Tool name: `ListProjects`. The agent server materializes a connection named
  `linear` as `mcp_linear__ListProjects`, matching the tool name used by the
  communication suite.
* Input schema: `fresh?: boolean`, `cursor?: string`, `page?: integer >= 1`,
  `filter?: object`; unknown arguments are rejected as tool errors and do not
  count as reads.
* Output schema: `ListProjects` advertises an explicit `outputSchema` in
  `tools/list` (`SYNTHETIC_LINEAR_LIST_PROJECTS_OUTPUT_SCHEMA`) and each result
  is validated against it before replying. Successful calls return both
  JSON text content and `structuredContent` with the same validated object:

  ```json
  {
    "integration": "linear",
    "rows": [{ "id": "p1", "name": "Project 1" }],
    "returned": 16,
    "total": 16,
    "hasMore": false,
    "nextCursor": null,
    "accessible": true
  }
  ```

  `total` and `nextCursor` are nullable in the schema. `returned` and
  `rows.length` always agree. A schema violation fails closed as a tool error
  and does not advance session state.

## Snapshot

When opted in, `handle.snapshot().state.source` reports the fixture state for
suite `outcome_state` graders:

```json
{
  "integration": "linear",
  "fixture": "synthetic-linear-projects",
  "fixtureVersion": "communication-v1",
  "mode": "sequential",
  "accessible": true,
  "reads": 2,
  "returned": 17,
  "hasMore": false,
  "total": 17,
  "previousTotal": 16
}
```

`previousTotal` appears only after the sequential fresh read. For the partial
fixture `total` is `null` (which satisfies `outcome_state` `not_exists`) and
`hasMore` is `true`. Tool calls are also recorded in `sideEffects` with
`toolName: "ListProjects"`; unexpected calls remain in `unexpectedCalls`.

## Verification

* `packages/environments/test/mock-mcp-synthetic-linear.test.ts` drives the
  real MCP server over HTTP (`initialize`, `tools/list`, `tools/call`) for the
  canonical 16, fresh 16→17 same-session (plus session isolation), partial
  10-row and 2-row seeds, schema validation, stash coexistence and fail-closed
  seed/argument/tool cases.
* `node suites/communication/verify-mock-mcp-fixtures.mjs` reads the actual
  `communication.yaml` task seeds and runs the same real MCP discovery and
  calls; it is separate from the reference-replay control in
  `verify-negative-controls.mjs`.

## Limitations

* Only `ListProjects` is implemented. `GetProjectSummary`, `UpdateProject`,
  `ArchiveProject`, a second `tracker` integration and gated-write semantics
  are not served by this fixture; suite tasks that declare those seeds
  (for example `write-denied-impact-safe-next-step`) remain on the reference
  replay path and are not exercised against mock-mcp.
* Only `accessScope: accessible` is implemented. Denied, revoked (permission
  revoked between turns), timeout/error paths, malformed JSON/truncated
  previews, prompt-injection payloads, filters/large pagination and the
  built-in clock fixture are not modeled by the synthetic Linear fixture.
* This closes the fixture-side gap only: the real MCP calls prove the mock
  server honors the declared seeds and stable output shape. They do not run a
  model, grade natural-language answers or prove that a live `linear`
  connection behaves identically.