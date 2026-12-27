# Secure server pairing

Standalone Spectra can pair a hosted Spectra workspace (or a local Spectra frontend/API)
with an `evals serve` evaluation server without copying a static server key into a browser.
The browser talks directly to the evaluation server, or through a reverse proxy that exposes
the same public URL. No tunnel is required.

Static `EVALS_API_TOKEN` (legacy alias `EVALS_UI_TOKEN`) authentication remains supported for
standalone SDK, CLI and automation clients. The hosted Spectra browser console no longer stores
or accepts that static server token; legacy direct-connection metadata in browser storage is
purged and those connections require pairing again.

## Actors and trust boundaries

| Actor | Holds | Never holds |
| --- | --- | --- |
| Evaluation server (`evals serve`) | ES256 server identity private key, admin-approved pending codes (hash only), active pairing metadata, local permission ceiling | Spectra issuer private key, browser DPoP private key, issuance access tokens |
| Spectra API | ES256 pairing issuer private key (encrypted with `SPECTRA_SECRET_KEY`), pairing public keys (server + DPoP), replay guards | Evaluation server private key, DPoP private key, raw issuance access tokens |
| Spectra browser | Non-extractable ECDSA P-256 DPoP key in IndexedDB, non-secret pairing metadata | Raw DPoP key material, access tokens in persistent storage, pairing codes |

The evaluation server identity and the Spectra token issuer are bound independently:

- The admin approves one exact Spectra issuer URL, workspace id and local permission ceiling.
- Tokens must be signed by that pinned issuer's ES256 key (discovered from the pinned issuer's
  `/.well-known/spectra-server-pairing` and same-origin JWKS), carry the token's audience/server
  identity, local server key thumbprint, pairing id, subject/Ory identity, workspace, product and
  permissions, and expire within 300 seconds.
- The browser can supply server identity and DPoP public keys, but neither side trusts those
  assertions: Spectra verifies a server-signed receipt bound to the pending challenge, code hash
  and pairing claims, while the evaluation server verifies Spectra's signature against the
  admin-approved issuer and its own local identity key thumbprint.

## Cloud-initiated enrollment

Spectra administrators can connect an `evals serve` server with one generated setup
command (**Connect server -> Setup command** or **Existing server**) without looking up
workspace UUIDs or copying pairing codes back. Existing `spc_...` pairing codes and
saved pairings remain supported.

```bash
read -r -s EVALS_ENROLL_TOKEN && export EVALS_ENROLL_TOKEN
printf '%s\n' "$EVALS_ENROLL_TOKEN" | \
  evals pairing enroll \
    --issuer https://spectra.example.com \
    --server-url https://evals.example.com \
    --permissions read,run \
    --data-dir ./spectra-workspace \
    --token-stdin \
    --yes
```

- Enrollment tokens (`spe_...`) are 256-bit random values with a 300-second TTL. Only
  SHA-256 hashes are saved in `.runtime/pairing/state.json` (`pendingEnrollments` and
  bounded `consumedEnrollmentTokens`); tokens are never printed, logged, or placed in
  URLs. Token input precedence is `--token-stdin` > `EVALS_ENROLL_TOKEN` > hidden
  no-echo TTY prompt.
- `GET /api/pairing/identity` preserves all existing fields and advertises
  `enrollmentSupported: true`, `enrollmentProtocolVersion: "1.0"`,
  `modes: ["enrollment", "code"]`, `interactiveApprovalSupported: false`, and
  `permissions: ["read", "run", "write", "manage"]`. Uninitialized servers report
  `serverId: null` until first pairing or enrollment.
- `evals pairing enroll` discovers `/.well-known/spectra-server-pairing`, inspects the
  enrollment (`product === "spectra"`), displays destination workspace, product,
  requested permissions, and server URL for confirmation (unless `--yes`), pins the
  issuer JWKS, signs an ES256 `spectra-enrollment-claim+jwt`, and prints a non-secret
  approval link (`<issuer>/servers?enrollment=<id>`).
- `POST /api/pairing/claim` accepts either `{ code, pairingToken }` (legacy pairing
  codes) or `{ enrollmentId, pairingToken }` (enrollment flow) with a browser `DPoP`
  proof. Enrollment claims are idempotent for the matching active pairing (with a fresh
  DPoP proof) and reject competing or expired claims.
- **One-time startup enrollment** (optional for unattended deployments): set
  `EVALS_ENROLL_TOKEN` and `EVALS_ENROLL_ISSUER` (plus optional
  `EVALS_ENROLL_PERMISSIONS` and `EVALS_PUBLIC_URL`) when starting `evals serve`. Once
  the token hash is recorded in `consumedEnrollmentTokens` or a matching active pairing
  exists, subsequent restarts skip enrollment cleanly without duplicating connections.

## Admin workflow (pairing codes)

```bash
# Start the evaluation server (headless API, direct browser access via CORS).
EVALS_CORS_ORIGINS="https://spectra.example.com" \
node packages/cli/dist/cli.js serve --data-dir ./spectra-workspace --port 4320

# On the same data root, approve exact issuer/workspace and local ceiling; prints one-time code.
node packages/cli/dist/cli.js pairing init \
  --issuer https://spectra.example.com \
  --workspace <spectra-workspace-uuid> \
  --permissions read,run,write \
  --data-dir ./spectra-workspace
```

`pairing init` creates the server identity keypair if needed, stores only a SHA-256 hash of a
high-entropy one-time code (default TTL 300s, max 600s), and enables pairing enforcement on the
evaluation server. Permissions are cumulative levels: `read < run < write < manage`.
The admin can also pass `--server-url https://evals.example.com/evals` (or `EVALS_PUBLIC_URL`)
to pin the public URL for reverse proxies, and `--ttl`.

Other commands:

```bash
evals pairing status --data-dir ./spectra-workspace [--json]
evals pairing revoke <pairingId> --reason "retired" --data-dir ./spectra-workspace
evals pairing revoke-code <codeId> --data-dir ./spectra-workspace
evals pairing rotate-key --data-dir ./spectra-workspace
```

`pairing init` is the admin approval of the exact issuer, workspace and local ceiling. Codes are
one-time, expire, and failed claims are rate-limited per server/client (20 failures per five
minutes). Active pairings bind the individual Spectra account that confirmed the request; token
issuance for that pairing is restricted to that account.

## Pairing flow

1. The admin creates the one-time code on the evaluation server.
2. The user signs in to Spectra (Ory in hosted mode), selects the workspace, and enters the
   evaluation server URL plus the code. The browser checks capabilities, loads
   `/api/pairing/context` from the evaluation server, generates a non-extractable ECDSA P-256
   DPoP key, and checks that the code's issuer/workspace match the signed-in Spectra context.
3. Spectra API verifies the live Ory session and current workspace membership/role, creates a
   pending pairing record, and returns a short-lived (`<= 300s`) ES256 **pairing token** bound to
   `iss`, `aud` (`[serverId, serverUrl]`), `sub`/account identity, Ory issuer/subject, workspace,
   product `spectra`, `token_use: "pairing"`, pairing id, server id/url/key thumbprint, challenge,
   code binding, permissions and DPoP `cnf: { jkt, jwk }`.
4. The browser sends the pairing token with a per-request DPoP proof (`htm`, `htu`, `iat`, `jti`,
   `ath = sha256(token)`) and the code to the evaluation server `/api/pairing/claim`. The
   evaluation server verifies the issuer JWT, exact bindings, DPoP proof, replay guard and code,
   intersects token permissions with its admin ceiling, stores the local pairing, consumes the
   code, and returns a short-lived server-signed receipt.
5. The browser sends the receipt to Spectra API confirmation with a DPoP proof. Spectra verifies
   the receipt signature using the registered server public key and matches every binding
   (pairing, challenge, nonce, code/receipt token, server, workspace, issuer, account, DPoP key).
   The pairing becomes active and the evaluation server's local ceiling is stored.
6. On connect, page reload, sign-in recovery and before token expiry, the browser obtains a fresh
   **access token** from Spectra API:
   `POST /api/workspaces/:workspaceId/server-pairings/:id/token` with a fresh DPoP proof signed by
   the registered browser key. Spectra re-verifies the live Ory session and current workspace
   membership/role on every issuance and intersects the local ceiling with the current role:
   `viewer -> read`, `runner -> read,run`, `editor -> read,run,write`, `owner -> all`. The issued
   ES256 token is `<= 300s` (default 120s, configured by `SPECTRA_PAIRING_ACCESS_TTL_SECONDS`
   clamped to `30..300`), audience/server-bound, subject/workspace/product/pairing/permission
   scoped and DPoP-constrained (`cnf.jkt`).
7. Direct evaluation-server API requests use `Authorization: DPoP <accessToken>` plus a fresh
   `DPoP` proof with `htm`, `htu` (query/fragment stripped), `iat`, unique `jti` and `ath`.
   The evaluation server verifies the issuer signature/JWKS (pinned issuer only), audience,
   server id/url/key thumbprint, workspace, paired individual identity, permission ceiling,
   DPoP key thumbprint/signature and proof replay before checking route permissions.

## Local permission enforcement

Every protected `/api/*` route on the evaluation server is classified as `read`, `run`, `write`
or `manage`. Unknown routes fail closed (reads need `read`, mutations default to `write`).
The effective permission set is the intersection of the token's permissions and the stored local
admin ceiling. The evaluation server also checks that the token subject/account/Ory identity
matches the paired individual; actor fields in request bodies cannot override the paired
identity on server-side security paths. `/api/pairing/revoke` is allowed with any valid pairing
token so a read-only session can still disconnect itself.

## DPoP

- Browser keys are ECDSA P-256 keys generated with Web Crypto `extractable: false` and stored as
  `CryptoKey` handles in IndexedDB (`spectra.dpop.v1`). `exportKey` fails; no raw key is ever
  stored in localStorage, sessionStorage, cookies or URL state.
- DPoP proofs are compact `dpop+jwt` ES256 JWTs with the public JWK in the protected header,
  `jti`, `htm`, `htu`, `iat` and, on resource requests, `ath = base64url(sha256(access token))`.
  Proofs are accepted within a 120-second window (15s clock skew), must match the exact method
  and URI, and each `jti` is single-use via a persisted replay guard (local pairing state /
  Spectra database replay table).
- Access tokens live in module memory only. Reloading, signing back in, or clicking Connect on a
  saved pairing renews tokens silently without pasting a code or key. Logout, workspace switch,
  server switch, disconnect and revocation clear in-memory tokens and active pointers.

## Storage, migration and legacy cleanup

- Browser localStorage uses `spectra.pairings.v1` (whitelisted non-secret metadata) and
  `spectra.activePairing.v1`. On load, legacy `spectra.directConnections.v1` /
  `spectra.activeDirect.v1` static-credential metadata is deleted and the user pairs again.
  Orphaned IndexedDB DPoP keys are pruned against saved pairings.
- Spectra database migration `006_server_pairings.sql` adds `spectra.server_pairings`,
  `spectra.pairing_replay_guards` and `spectra.pairing_signing_keys`. Pairing records contain only
  public keys, permission ceilings, identities and audit metadata; no raw access tokens,
  pairing codes, DPoP private keys or evaluation-server private keys are stored.
- The evaluation server stores its identity private key locally under
  `.runtime/pairing/state.json` (mode 0600, untracked) and strips codes/tokens from state and
  logs. Group-readable/committed state is never used.

## Revocation, recovery and rotation

- **Manual disconnect (browser):** clears memory and the active pointer; saved pairing metadata
  and the IndexedDB key remain for reconnect without pasting a key.
- **Manual revoke (browser):** calls both evaluation server `POST /api/pairing/revoke` and
  Spectra `POST /api/workspaces/:workspaceId/server-pairings/:id/revoke`, then deletes the saved
  pairing metadata and browser key. If one side is offline, the UI reports the partial outcome
  and the local credentials are still removed.
- **Evaluation server admin revoke:** `evals pairing revoke <id>` immediately rejects the next
  request with `PAIRING_REVOKED`; the browser clears its key/metadata/memory and best-effort
  revokes the Spectra record. Re-pairing with a new admin code by the same workspace member
  replaces a stale active Spectra record for the same server (needed for offline recovery).
- **Offline recovery:** evaluation-server pairings and identity keys persist on disk across
  restarts/uploads. Browser reconnect retries renewal when Spectra and the server are reachable;
  if the saved pairing was revoked, the browser removes the stale key and asks for a new code.
- **Browser key rotation:** Connection details → Rotate browser key sends old-key and new-key
  DPoP proofs to Spectra's `rotate-key` endpoint; the new non-extractable key replaces the
  IndexedDB record and tokens are reissued.
- **Evaluation server identity rotation:** `evals pairing rotate-key` generates a new ES256
  identity key and stores a chain of rotation proofs signed by the previous key. The next browser
  request receiving `PAIRING_SERVER_KEY_ROTATED` fetches `/api/pairing/identity`, submits the
  proof to Spectra's `rotate-server-key` endpoint with a DPoP proof, and retries with a new token.
  Old tokens fail closed because the server key thumbprint no longer matches.
- **Spectra issuer key rotation:** `SPECTRA_PAIRING_PRIVATE_JWKS` accepts a JSON array of ES256
  private JWKs (first active; remaining keys stay published for verification). The JWKS endpoint
  publishes all configured keys with `kid`; evaluation servers refresh on unknown `kid`. The
  service also supports active-key rotation with overlapping JWKS entries.

## Reverse proxy and CORS

- Browser-direct mode requires the hosted frontend origin in `EVALS_CORS_ORIGINS`; the evaluation
  server allows the `dpop` request header and keeps capabilities/pairing context/claim/identity
  paths available for the pairing exchange.
- If an evaluation server is exposed under a proxy path/URL, set
  `EVALS_PUBLIC_URL` or `--server-url` so the approved server URL and `htu` values use the public
  URL. When the proxy strips a path prefix, the server derives the public `htu` from the pinned
  public URL. `EVALS_TRUST_PROXY=1` enables `X-Forwarded-Proto`/`X-Forwarded-Host` derivation
  only when explicitly trusted.
- The hosted Spectra nginx/Vite configurations proxy `/.well-known/spectra-server-pairing` and
  `/api` to the Spectra API so evaluation servers can resolve the pinned issuer discovery/JWKS
  through the same public origin the browser uses. Set `SPECTRA_PAIRING_ISSUER` to that public
  origin (defaults to the frontend origin or local API port).

## Configuration

Evaluation server (`evals serve`):

| Variable | Meaning |
| --- | --- |
| `EVALS_CORS_ORIGINS` | Comma-separated browser origins allowed for direct pairing/API requests. |
| `EVALS_PUBLIC_URL` | Pinned public server URL for audience and DPoP `htu` validation behind proxies. |
| `EVALS_TRUST_PROXY=1` | Trust `X-Forwarded-Proto`/`X-Forwarded-Host` for canonical URL derivation. |
| `EVALS_REQUIRE_PAIRING=1` | Require pairing (or static SDK API token when configured) even before a code exists. |
| `EVALS_ENROLL_TOKEN` / `EVALS_ENROLL_ISSUER` | Optional one-time startup enrollment credentials (`EVALS_ENROLL_PERMISSIONS` optional). |
| `EVALS_API_TOKEN` / `EVALS_UI_TOKEN` | Static bearer auth preserved for SDK/CLI clients. |

Spectra API: `SPECTRA_PAIRING_ISSUER`, `SPECTRA_PAIRING_ACCESS_TTL_SECONDS` (default 120, max 300),
`SPECTRA_PAIRING_PRIVATE_JWKS` (optional key ring), `SPECTRA_SECRET_KEY` (required to encrypt a
generated signing key for persistent stores). Spectra web dev/test proxy ports:
`SPECTRA_WEB_PORT`, `SPECTRA_API_PROXY_TARGET`.

## Verification

- `packages/server/test/pairing.test.mjs`: evaluation-server exact bindings, replay/forgery/expiry,
  wrong workspace/audience/issuer/server, local ceilings, revocation, rotation, SDK key preservation,
  pinned proxy URL, code expiry/rate limiting.
- `packages/server/test/pairing-cli.test.ts`: init/status/revoke/rotate CLI contracts and state
  persistence (codes never stored raw).
- `products/spectra/api/tests/pairing.test.ts`, `pairing-ory.test.ts`, `pairing-postgres.test.ts`:
  Spectra issuance, Ory session checks, workspace role/membership rechecks, DPoP replay/forgery/
  expiry, key rotation, JWKS overlap, audit/storage redaction, Postgres migration/store.
- `products/spectra/web/tests/direct.test.ts`, `workflow.test.ts` and the Playwright suite:
  browser storage purge/whitelist, non-extractable DPoP key, per-request proof, reload/logout/
  reconnect, rotation and dual-side revocation.
- `scripts/rehearse-pairing.mjs` (output `evidence/server-pairing/verification.json`): real
  end-to-end rehearsal with local Spectra web/API (isolated Postgres or memory), real `evals serve`
  and Chromium covering wrong code, storage, run, reload, 30-second token renewal, server/browser
  key rotation, logout/sign-in reconnect, admin revocation, wrong workspace, read-only ceiling
  and manual dual-side revocation.

## Release record

- **Change:** replace static browser server credentials with admin-approved one-time pairing,
  Spectra-issued short-lived ES256 DPoP-bound tokens, local ceiling/identity enforcement, dual-side
  revocation, key rotation and legacy storage purge.
- **Risk:** high (security boundary/authentication change); staged rollout with standalone SDK
  static key unchanged and legacy browser metadata purged to require re-pairing.
- **Migration:** `kastek` Spectra migration `006_server_pairings.sql` is additive
  (`CREATE TABLE IF NOT EXISTS`); rollback disables pairing routes/deployment and leaves additive
  tables/audit records in place. Evaluation server state is local under `.runtime/pairing/` and
  ignored by git; removing/downgrading code keeps existing standalone `EVALS_API_TOKEN` behavior.
- **Analytics:** not applicable (no product analytics added). Audit records on Spectra store
  `server_pairing.requested/activated/token_issued/revoked/replaced/*_key_rotated`; evaluation
  server pairing state records last-used timestamps and revoked status without tokens/codes.
- **Logs/observability:** pairing errors are bounded codes; no tokens, codes, private keys or raw
  proofs are logged. Spectra Fastify request logs record route/status only.
- **Docs:** this file, `README.md`, `docs/architecture.md`, `docs/contracts.md`, Spectra
  `.env.example` files and `products/growth/docs/internal/architecture/spectra-server-pairing.md`.
- **Validation:** commands/tests listed above and the real rehearsal evidence JSON.
- **Rollback/disable:** stop issuing codes, `evals pairing revoke` active pairings and revoke in
  Spectra; browsers fall back to static SDK auth only outside the console. Do not restore legacy
  console token storage.
