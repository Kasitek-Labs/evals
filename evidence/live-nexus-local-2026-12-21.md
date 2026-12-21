# Live Nexus verification evidence — local preview (2026-12-21)

This records a live local Nexus test for Kasitek-Labs/evals#143. It used a real running Agent Server API (branch `feat/issue-151-observability`, commit `3b98f82`), real OpenRouter provider calls through a free provider connection, a real isolated test-account HTTP tool (`notes_write` -> isolated local notes service at `127.0.0.1:4320`), and the hosted Spectra API/UI from the Kastek branch `feat/issue-143-spectra-inspection` (`5cbad0571` at the time of the final run). No paid model was requested and no production resource was touched.

## Setup and pinned identity

- Hosted workspace: `b678543b-86a5-4963-84ce-e4d0b4b0c2bc` (local Spectra Ory test account `spectra-issue119@example.test`)
- Connected Nexus server: `http://127.0.0.1:4303` via encrypted connection `ea591be6-af2b-4b25-84c2-382372d7ee14` (no raw key in target/run snapshots)
- Pinned Nexus target: `d3cf4f6a-8493-4f85-b35d-f927ce6272c6` (`Spectra Live Notes Nexus 1797883967412`, kind `nexus`)
- Agent: `Spectra Live Notes Direct Free 1797883832` id `8045e681-4337-4920-9f4a-b248fdeb1bc3`; published revision id `3872493a-6d2a-42cf-8ecc-a75da883018a`; deployment id `37660adf-300f-4964-a8c8-01243dae86f7`
- Provider: real OpenRouter free-model connection `pc_7304707dfb79be0c19610aff`, requested model `openrouter/free`; served free models are listed per run below.
- Note on provider path: the earlier KasiTek Auto local proxy path hit upstream HTTP 429 during retries, so the final matrix run used a direct OpenRouter provider connection with the same real provider key and free models only. No paid model override was accepted or used.
- Test-account tool: `notes_write` (inline HTTP tool, write risk, manual approval, idempotency key) posting to the local isolated notes service; the service keeps independent receipt IDs and a request log.

## Hosted flows

| Flow | Run / trial | Outcome | Verifier | Model calls | Tool calls | Tokens (in/out/total) | Native ATIF v2 | Reconciliation |
| --- | --- | --- | --- | ---: | ---: | --- | --- | --- |
| `nexus-quick-pass` | `249445ed-3b0c-4f78-957a-8968f4a240b5` / `56dac272-9944-4d29-ae25-725cfe2b2fd1` | passed (passed) | passed | 2 | 1 | 1046/257/1303 | source=native; trajectory=reported; events=reported; tokens=reported; cost=unavailable; warnings=0 | server model.completed=2, tool.completed=1, match=True |
| `nexus-quick-fail` | `81587ea6-d1a6-4421-bcb7-672a870b0a1c` / `9399e724-8064-4f7f-9d2d-fea0c5831f03` | failed (failed) | failed (assertion_failed) | 2 | 1 | 208/130/338 | source=native; trajectory=reported; events=reported; tokens=reported; cost=unavailable; warnings=0 | server model.completed=2, tool.completed=1, match=True |
| `nexus-plan-pass` | `de988a8f-de8d-4273-8482-6c11746a3572` / `55739f13-40e0-4269-ae3e-1aaf304ecdec` | passed (passed) | passed | 2 | 1 | 876/248/1124 | source=native; trajectory=reported; events=reported; tokens=reported; cost=unavailable; warnings=0 | server model.completed=2, tool.completed=1, match=True |

### Actual served models and external execution correlation

- **nexus-quick-pass**: Spectra run `249445ed-3b0c-4f78-957a-8968f4a240b5` -> trial `56dac272-9944-4d29-ae25-725cfe2b2fd1` -> Nexus session `ee478583-6c33-41ed-be52-cd4b3735899f`, run `396eae7e-5423-4468-89fc-363dce3f895f`.
  - Engine metrics: `{"latencyMs":5884,"turns":1,"modelCalls":2,"toolCalls":1,"inputTokens":1046,"outputTokens":257,"cacheReadTokens":0,"reasoningTokens":80,"totalTokens":1303}`
  - Server native final metrics: `{"total_llm_calls":2,"total_input_tokens":1046,"total_output_tokens":257}`
  - Server event counts: `{"model_started":2,"model_completed":2,"tool_requested":1,"tool_completed":1,"tool_denied":0,"provider_served":2}`
  - Tool action(s): `[{"name":"notes_write","arguments":{"note":"hosted-note-1797883967412","account":"spectra-live-1797883967412"}}]`
  - Verification: `[{"label":"notes-save:contains","status":"passed","errorCategory":null}]`
  - Actual provider-served model(s): `nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3.5-lightning:free`
- **nexus-quick-fail**: Spectra run `81587ea6-d1a6-4421-bcb7-672a870b0a1c` -> trial `9399e724-8064-4f7f-9d2d-fea0c5831f03` -> Nexus session `b228fe26-9665-4a98-addc-b03c6237837d`, run `f19c413e-7a11-4bb8-a979-1f04f9a59ed6`.
  - Engine metrics: `{"latencyMs":13439,"turns":1,"modelCalls":2,"toolCalls":1,"inputTokens":208,"outputTokens":130,"cacheReadTokens":0,"reasoningTokens":86,"totalTokens":338}`
  - Server native final metrics: `{"total_llm_calls":2,"total_input_tokens":208,"total_output_tokens":130}`
  - Server event counts: `{"model_started":2,"model_completed":2,"tool_requested":1,"tool_completed":1,"tool_denied":0,"provider_served":2}`
  - Tool action(s): `[{"name":"notes_write","arguments":{"note":"hosted-failed-1797883967412","account":"spectra-live-fail-1797883967412"}}]`
  - Verification: `[{"label":"notes-fail:contains","status":"failed","errorCategory":"assertion_failed"}]`
  - Actual provider-served model(s): `liquid/lfm-3-1.7b:free`, `recursive/flint-v1.1:free`
- **nexus-plan-pass**: Spectra run `de988a8f-de8d-4273-8482-6c11746a3572` -> trial `55739f13-40e0-4269-ae3e-1aaf304ecdec` -> Nexus session `0b60d06c-b42e-4642-95a1-1221e09d9691`, run `3f6bdf10-08a8-4949-b6ad-32caac7a95c1`.
  - Engine metrics: `{"latencyMs":8477,"turns":1,"modelCalls":2,"toolCalls":1,"inputTokens":876,"outputTokens":248,"cacheReadTokens":128,"reasoningTokens":113,"totalTokens":1124}`
  - Server native final metrics: `{"total_llm_calls":2,"total_input_tokens":876,"total_output_tokens":248}`
  - Server event counts: `{"model_started":2,"model_completed":2,"tool_requested":1,"tool_completed":1,"tool_denied":0,"provider_served":2}`
  - Tool action(s): `[{"name":"notes_write","arguments":{"note":"hosted-note-1797883967412","account":"spectra-live-1797883967412"}}]`
  - Verification: `[{"label":"notes-save:contains","status":"passed","errorCategory":null}]`
  - Actual provider-served model(s): `recursive/flint-v1.1:free`, `nvidia/nemotron-3.5-lightning:free`

## Test-account read-back and cleanup

- Quick run wrote note `hosted-note-1797883967412` to account `spectra-live-1797883967412`; independent GET returned 1 receipt(s), matching reported tool calls = True.
- Failed-answer run wrote note `hosted-failed-1797883967412` to account `spectra-live-fail-1797883967412`; independent GET returned 1 receipt(s) even though the answer grader failed (`assertion_failed`), proving tool activity is retained separately from the verdict.
- Regression plan run wrote note `hosted-note-1797883967412` to the same isolated account; plan receipt `272f91d7-1342-4f01-9d6f-271fb4db7bcc` was verified in the independent store (`True`).
- Cleanup deleted pass/plan notes (2) and fail note (1); remaining notes: pass=0, fail=0, plan=0.

## Regression plan comparison

- Plan `spectra-live-plan-1797883967412` execution `cfd7fff9-53d5-4066-942c-eaef90be2954`: status `completed`, verdict `passing` compared with baseline run `249445ed-3b0c-4f78-957a-8968f4a240b5`.
- Comparison summary: `{"total":1,"passed":1,"failed":0,"regressed":0,"improved":0,"unchangedPass":1,"unchangedFail":0,"added":0,"removed":0}`
- Baseline record: `bfad94c5-4516-4437-a121-d3d24317c243` label `Spectra live Nexus baseline 1797883967412`.

## Denial/approval check

Direct adapter checks against the same live Nexus server and test tool:
- Approved call run `946ae008-346d-4e79-aaf8-981da377664f` (session `1d56a0a9-5e77-40d1-85e3-db32ca775936`) executed `notes_write`, returned a receipt, and the independent store contained the note; `modelCalls=2`, `toolCalls=1`, native ATIF v2 trajectory/event docs validated.
- Denied call run `eff50738-e24d-4d86-8851-a82a8f3dc72c` (session `dcdf9ce2-5341-402e-9703-62674cd94928`) reported approval `denied` and tool status `denied`; independent GET for the denied account returned `[]` — the external resource did not change.

## ATIF v2 validation and artifacts

All six exported/server ATIF v2 NDJSON files were validated against the pinned upstream schema/semantic validator (`validateAtifV2Ndjson` from `@kasitek/evals-contracts`) with **0 issues**: 54 records (quick pass), 58 records (quick fail), 79 records (plan pass) for both Spectra export and raw Nexus server output.

- `nexus-plan-pass-uiScreenshot`: `/tmp/opencode/spectra-live-nexus-plan-pass-ui.png`
- `nexus-plan-passAtifV2`: `/tmp/opencode/spectra-live-nexus-plan-pass-atif-v2.jsonl`
- `nexus-plan-passServerAtifV2`: `/tmp/opencode/spectra-live-nexus-plan-pass-nexus-server-atif-v2.jsonl`
- `nexus-plan-passServerRun`: `/tmp/opencode/spectra-live-nexus-plan-pass-nexus-server-run.json`
- `nexus-quick-failAtifV2`: `/tmp/opencode/spectra-live-nexus-quick-fail-atif-v2.jsonl`
- `nexus-quick-failScreenshot`: `/tmp/opencode/spectra-live-nexus-quick-fail.png`
- `nexus-quick-failServerAtifV2`: `/tmp/opencode/spectra-live-nexus-quick-fail-nexus-server-atif-v2.jsonl`
- `nexus-quick-failServerRun`: `/tmp/opencode/spectra-live-nexus-quick-fail-nexus-server-run.json`
- `nexus-quick-passAtifV2`: `/tmp/opencode/spectra-live-nexus-quick-pass-atif-v2.jsonl`
- `nexus-quick-passScreenshot`: `/tmp/opencode/spectra-live-nexus-quick-pass.png`
- `nexus-quick-passServerAtifV2`: `/tmp/opencode/spectra-live-nexus-quick-pass-nexus-server-atif-v2.jsonl`
- `nexus-quick-passServerRun`: `/tmp/opencode/spectra-live-nexus-quick-pass-nexus-server-run.json`
- `planRunScreenshot`: `/tmp/opencode/spectra-live-nexus-plan-run.png`

Screenshots captured from the hosted Spectra UI (1440×1000, signed in via shared local Ory):
- Quick pass trajectory + verification: `/tmp/opencode/spectra-live-nexus-quick-pass.png`
- Forced failure trajectory + verification: `/tmp/opencode/spectra-live-nexus-quick-fail.png`
- Regression plan run detail: `/tmp/opencode/spectra-live-nexus-plan-run.png`

Notes: benign browser console 401s came from the initial unauthenticated session probe before Ory sign-in; no page errors occurred after login. The live flow also exposed and fixed a redaction bug where the key-based redactor replaced `atifV2.coverage.tokens: "reported"` with `[REDACTED]` (evals commit `c841666`; refreshed Kastek vendor tarballs commit `5cbad0571`).

