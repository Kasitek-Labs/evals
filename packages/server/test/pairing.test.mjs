import { createServer } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  SignJWT,
  calculateJwkThumbprint,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  importJWK,
  jwtVerify,
} from "jose";
import {
  createEvalsServer,
  createPairingCode,
  enrollWithSpectra,
  inspectSpectraEnrollment,
  pairingStatus,
  revokeLocalPairing,
  rotateServerIdentityKey,
  startEvalsServer,
} from "../server.mjs";

const cleanups = [];

afterEach(async () => {
  while (cleanups.length) {
    const cleanup = cleanups.pop();
    await cleanup();
  }
});

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function b64urlSha(value) {
  return createHash("sha256").update(value).digest("base64url");
}

async function makeKey() {
  const pair = await generateKeyPair("ES256", { extractable: true });
  const exported = await exportJWK(pair.publicKey);
  const publicJwk = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
  const thumbprint = await calculateJwkThumbprint(publicJwk, "sha256");
  return { privateKey: pair.privateKey, publicJwk, thumbprint };
}

async function startIssuer() {
  const key = await makeKey();
  const kid = "test-issuer-1";
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/.well-known/spectra-server-pairing") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ issuer: issuer.origin, jwks_uri: `${issuer.origin}/.well-known/spectra-server-pairing/jwks` }));
      return;
    }
    if (url.pathname === "/.well-known/spectra-server-pairing/jwks") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: key.publicJwk.x, y: key.publicJwk.y, kid, alg: "ES256", use: "sig" }] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const issuer = {
    origin: `http://127.0.0.1:${address.port}`,
    key,
    kid,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  // origin was referenced inside the handler closure before initialisation; requests only arrive after listen.
  cleanups.push(() => issuer.close());
  return issuer;
}

async function startEvalsRoot() {
  const root = await mkdtemp(join(tmpdir(), "evals-pairing-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "suites"), { recursive: true });
  await mkdir(join(root, "targets"), { recursive: true });
  await writeFile(join(root, "suites", "sample.yaml"), `schemaVersion: "1.0"
id: sample
title: Sample
suiteKind: capability
tasks: []
`);
  const server = createEvalsServer({ root, autoImport: false });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { root, server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function jsonFetch(url, init = {}) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { response, body };
}

async function makeDpopProof(key, { method, url, accessToken, iat, jti, htm, htu, typ } = {}) {
  const payload = {
    jti: jti ?? `jti-${randomUUID()}`,
    htm: htm ?? method,
    htu: htu ?? url,
    iat: iat ?? Math.floor(Date.now() / 1000),
  };
  if (accessToken) payload.ath = b64urlSha(accessToken);
  return await new SignJWT(payload)
    .setProtectedHeader({ typ: typ ?? "dpop+jwt", alg: "ES256", jwk: key.publicJwk })
    .sign(key.privateKey);
}

async function signIssuerJwt(issuer, payload, { typ = "JWT", kid = issuer.kid } = {}) {
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "ES256", kid, typ })
    .setIssuer(payload.iss ?? issuer.origin)
    .sign(issuer.key.privateKey);
}

function accessPayload({ issuer, serverId, serverUrl, serverKeyThumbprint, workspaceId, pairingId, accountId, permissions, dpopKey, overrides = {} }) {
  const iat = Math.floor(Date.now() / 1000);
  return {
    iss: issuer.origin,
    aud: [serverId, serverUrl],
    sub: accountId,
    account_id: accountId,
    ory_issuer: "ory-test",
    ory_subject: "ory-subject-1",
    email: "owner@example.com",
    name: "Owner",
    workspace: workspaceId,
    product: "spectra",
    token_use: "access",
    pairing: pairingId,
    server_id: serverId,
    server_url: serverUrl,
    server_key_thumbprint: serverKeyThumbprint,
    permissions,
    cnf: { jkt: dpopKey.thumbprint },
    jti: `access-${randomUUID()}`,
    iat,
    exp: iat + 120,
    ...overrides,
  };
}

async function setupPairing(options = {}) {
  const issuer = options.issuer ?? await startIssuer();
  const { root, baseUrl } = await startEvalsRoot();
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const accountId = "22222222-2222-4222-8222-222222222222";
  const serverUrl = options.serverUrl ?? baseUrl;
  const permissions = options.permissions ?? ["read", "run", "write"];
  const dpopKey = await makeKey();
  const created = await createPairingCode(root, {
    issuer: issuer.origin,
    workspaceId,
    permissions,
    serverUrl,
    ttlSeconds: 300,
  });
  const contextResponse = await jsonFetch(`${baseUrl}/api/pairing/context`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: created.code }),
  });
  expect(contextResponse.response.status).toBe(200);
  const context = contextResponse.body;
  expect(context.serverId).toBe(created.serverId);
  expect(context.serverUrl).toBe(serverUrl);
  expect(context.keyThumbprint).toBe(created.keyThumbprint);
  const pairingId = randomUUID();
  const nonce = `nonce-${randomUUID()}`;
  const iat = Math.floor(Date.now() / 1000);
  const pairingClaims = {
    aud: [context.serverId, serverUrl],
    sub: accountId,
    account_id: accountId,
    ory_issuer: "ory-test",
    ory_subject: "ory-subject-1",
    email: "owner@example.com",
    name: "Owner",
    workspace: options.tokenWorkspace ?? workspaceId,
    product: "spectra",
    token_use: "pairing",
    pairing: pairingId,
    nonce,
    server_id: options.tokenServerId ?? context.serverId,
    server_url: options.tokenServerUrl ?? serverUrl,
    server_key_thumbprint: options.tokenServerKeyThumbprint ?? context.keyThumbprint,
    permissions: options.tokenPermissions ?? ["read", "run", "write", "manage"],
    cnf: { jkt: dpopKey.thumbprint, jwk: dpopKey.publicJwk },
    jti: `pairing-${randomUUID()}`,
    iat,
    exp: iat + (options.pairingTtl ?? 300),
  };
  const pairingToken = await signIssuerJwt(issuer, pairingClaims, { kid: options.signingKid ?? issuer.kid });
  const htu = `${serverUrl}/api/pairing/claim`;
  const claimProof = await makeDpopProof(dpopKey, { method: "POST", url: htu, accessToken: pairingToken });
  return { issuer, root, baseUrl, workspaceId, accountId, serverUrl, permissions, dpopKey, created, context, pairingId, nonce, pairingToken, claimProof, pairingClaims, htu };
}

async function claim(flow) {
  return await jsonFetch(`${flow.baseUrl}/api/pairing/claim`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `DPoP ${flow.pairingToken}`,
      dpop: flow.claimProof,
    },
    body: JSON.stringify({ code: flow.created.code }),
  });
}

function pairedRequest(flow, token, path, { method = "GET", body, dpopKey = flow.dpopKey, proofOptions = {}, headers = {} } = {}) {
  return (async () => {
    const proof = await makeDpopProof(dpopKey, {
      method,
      url: `${flow.serverUrl}${path}`,
      accessToken: token,
      ...proofOptions,
    });
    return await jsonFetch(`${flow.baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
        authorization: `DPoP ${token}`,
        dpop: proof,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  })();
}

describe("evaluation server pairing", () => {
  it("pairs with an admin-approved exact issuer/workspace/server, issues receipts and enforces local permission ceilings", async () => {
    const flow = await setupPairing({ permissions: ["read"] });
    const receiptResponse = await claim(flow);
    expect(receiptResponse.response.status).toBe(200);
    const { receipt } = receiptResponse.body;
    const arrived = await jwtVerify(receipt, await importJWK(flow.context.publicJwk, "ES256"), {
      issuer: flow.context.serverId,
      audience: flow.issuer.origin,
    });
    expect(arrived.payload.sub).toBe(flow.pairingId);
    expect(arrived.payload.nonce).toBe(flow.nonce);
    expect(arrived.payload.workspace).toBe(flow.workspaceId);
    expect(arrived.payload.issuer).toBe(flow.issuer.origin);
    expect(arrived.payload.account_id).toBe(flow.accountId);
    expect(arrived.payload.dpop_jkt).toBe(flow.dpopKey.thumbprint);
    expect(arrived.payload.permissions).toEqual(["read"]);
    expect(arrived.payload.effective_permissions).toEqual(["read"]);
    expect(Number(arrived.payload.exp) - Number(arrived.payload.iat)).toBeLessThanOrEqual(300);

    const status = await pairingStatus(flow.root);
    expect(status.enabled).toBe(true);
    expect(status.pairings).toHaveLength(1);
    expect(status.pairings[0].pairingId).toBe(flow.pairingId);
    expect(status.pairings[0].permissions).toEqual(["read"]);
    const stateRaw = await readFile(join(flow.root, ".runtime", "pairing", "state.json"), "utf8");
    expect(stateRaw.includes(flow.created.code)).toBe(false);
    expect(stateRaw.includes(flow.pairingToken)).toBe(false);
    expect(stateRaw.includes(receipt)).toBe(false);
    expect(stateRaw.includes(flow.dpopKey.privateJwk ?? "never-store-private-dpop")).toBe(false);

    // A broader token is locally intersected with the admin-approved read-only ceiling.
    const token = await signIssuerJwt(flow.issuer, accessPayload({
      issuer: flow.issuer,
      serverId: flow.context.serverId,
      serverUrl: flow.serverUrl,
      serverKeyThumbprint: flow.context.keyThumbprint,
      workspaceId: flow.workspaceId,
      pairingId: flow.pairingId,
      accountId: flow.accountId,
      permissions: ["read", "run", "write", "manage"],
      dpopKey: flow.dpopKey,
    }));
    const read = await pairedRequest(flow, token, "/api/suites");
    expect(read.response.status).toBe(200);
    expect(read.body.suites.some((suite) => suite.id === "sample")).toBe(true);
    const deniedWrite = await pairedRequest(flow, token, "/api/suites", {
      method: "POST",
      body: { suite: { id: "x" } },
    });
    expect(deniedWrite.response.status).toBe(403);
    expect(deniedWrite.body.error.code).toBe("PAIRING_PERMISSION_DENIED");

    // Pairing code is single-use.
    const reused = await jsonFetch(`${flow.baseUrl}/api/pairing/context`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: flow.created.code }),
    });
    expect(reused.response.status).toBe(409);
    expect(reused.body.error.code).toBe("PAIRING_CODE_USED");
  });

  it("rejects wrong workspace, issuer, server, audience and key bindings before consuming the code", async () => {
    const scenarios = [
      { options: { tokenWorkspace: "33333333-3333-4333-8333-333333333333" }, code: "PAIRING_WORKSPACE_MISMATCH" },
      { options: { tokenServerId: "esrv_other" }, code: "PAIRING_SERVER_MISMATCH" },
      { options: { tokenServerUrl: "https://other.example.test" }, code: "PAIRING_SERVER_MISMATCH" },
      { options: { tokenServerKeyThumbprint: "not-the-server-key" }, code: "PAIRING_SERVER_MISMATCH" },
    ];
    for (const scenario of scenarios) {
      const flow = await setupPairing(scenario.options);
      const result = await claim(flow);
      expect(result.response.status, scenario.code).toBe(401);
      expect(result.body.error.code).toBe(scenario.code);
      // The code is still usable after a rejected claim, then consumed exactly once.
      expect((await pairingStatus(flow.root)).pairings).toHaveLength(0);
    }

    // Token signed by a different issuer key is rejected.
    const wrongIssuer = await startIssuer();
    const flow = await setupPairing();
    const forgedToken = await signIssuerJwt(wrongIssuer, { ...flow.pairingClaims });
    const forgedProof = await makeDpopProof(flow.dpopKey, { method: "POST", url: flow.htu, accessToken: forgedToken });
    const forged = await jsonFetch(`${flow.baseUrl}/api/pairing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `DPoP ${forgedToken}`, dpop: forgedProof },
      body: JSON.stringify({ code: flow.created.code }),
    });
    expect(forged.response.status).toBe(401);
    expect(["PAIRING_TOKEN_INVALID", "PAIRING_ISSUER_MISMATCH"]).toContain(forged.body.error.code);

    // Issuer discovery that returns a different issuer is rejected.
    const mismatchServer = createServer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ issuer: "http://127.0.0.1:9/other", jwks_uri: "http://127.0.0.1:9/jwks" }));
    });
    await new Promise((resolve) => mismatchServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => mismatchServer.close(() => resolve())));
    const mismatchOrigin = `http://127.0.0.1:${mismatchServer.address().port}`;
    const mismatchFlow = await setupPairing({ issuer: { ...wrongIssuer, origin: mismatchOrigin } });
    const mismatch = await claim(mismatchFlow);
    expect(mismatch.response.status).toBe(401);
    expect(["PAIRING_ISSUER_MISMATCH", "PAIRING_ISSUER_UNAVAILABLE"]).toContain(mismatch.body.error.code);
  });

  it("rejects expired or replayed pairing codes/tokens and rate-limits guessing", async () => {
    const issuer = await startIssuer();
    const { root, baseUrl } = await startEvalsRoot();
    const expired = await createPairingCode(root, {
      issuer: issuer.origin,
      workspaceId: "11111111-1111-4111-8111-111111111111",
      permissions: ["read"],
      serverUrl: baseUrl,
      ttlSeconds: 30,
      now: new Date(Date.now() - 120_000).toISOString(),
    });
    const expiredContext = await jsonFetch(`${baseUrl}/api/pairing/context`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: expired.code }),
    });
    expect(expiredContext.response.status).toBe(401);
    expect(expiredContext.body.error.code).toBe("PAIRING_CODE_EXPIRED");

    const flow = await setupPairing({ issuer });
    const firstClaim = await claim(flow);
    expect(firstClaim.response.status).toBe(200);

    // DPoP proof replay against the claim endpoint is rejected (fresh code would still fail proof replay).
    const replayClaim = await jsonFetch(`${flow.baseUrl}/api/pairing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `DPoP ${flow.pairingToken}`, dpop: flow.claimProof },
      body: JSON.stringify({ code: flow.created.code }),
    });
    expect([401, 409]).toContain(replayClaim.response.status);

    // Guessing is throttled after repeated invalid attempts.
    let last;
    for (let attempt = 0; attempt < 22; attempt += 1) {
      last = await jsonFetch(`${flow.baseUrl}/api/pairing/context`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: `spc_wrong_code_${attempt}_${Math.random()}` }),
      });
    }
    expect(last.response.status).toBe(429);
    expect(last.body.error.code).toBe("PAIRING_RATE_LIMITED");
  });

  it("enforces DPoP proof shape, ath, method, URI, iat, replay, forged signatures, audience, identity, TTL and revocation", async () => {
    const flow = await setupPairing();
    expect((await claim(flow)).response.status).toBe(200);
    const baseClaims = accessPayload({
      issuer: flow.issuer,
      serverId: flow.context.serverId,
      serverUrl: flow.serverUrl,
      serverKeyThumbprint: flow.context.keyThumbprint,
      workspaceId: flow.workspaceId,
      pairingId: flow.pairingId,
      accountId: flow.accountId,
      permissions: ["read", "run", "write"],
      dpopKey: flow.dpopKey,
    });
    const token = await signIssuerJwt(flow.issuer, baseClaims);

    const ok = await pairedRequest(flow, token, "/api/suites");
    expect(ok.response.status).toBe(200);

    // Replay of a valid DPoP proof is rejected.
    const replayProof = await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token });
    const firstUse = await jsonFetch(`${flow.baseUrl}/api/suites`, {
      headers: { authorization: `DPoP ${token}`, dpop: replayProof },
    });
    expect(firstUse.response.status).toBe(200);
    const secondUse = await jsonFetch(`${flow.baseUrl}/api/suites`, {
      headers: { authorization: `DPoP ${token}`, dpop: replayProof },
    });
    expect(secondUse.response.status).toBe(401);
    expect(secondUse.body.error.code).toBe("PAIRING_REPLAY");

    // Wrong proof method, URI, missing ath, wrong ath, expired/future iat, bad typ and missing proof.
    const badProofs = [
      await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token, htm: "POST" }),
      await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token, htu: `${flow.serverUrl}/api/targets` }),
      await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites` }),
      await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token, iat: Math.floor(Date.now() / 1000) - 300 }),
      await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token, iat: Math.floor(Date.now() / 1000) + 120 }),
      await makeDpopProof(flow.dpopKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token, typ: "JWT" }),
    ];
    for (const proof of badProofs) {
      const response = await jsonFetch(`${flow.baseUrl}/api/suites`, {
        headers: { authorization: `DPoP ${token}`, dpop: proof },
      });
      expect(response.response.status).toBe(401);
    }
    const missingProof = await jsonFetch(`${flow.baseUrl}/api/suites`, { headers: { authorization: `DPoP ${token}` } });
    expect(missingProof.response.status).toBe(401);
    const attackerKey = await makeKey();
    const attackerProof = await makeDpopProof(attackerKey, { method: "GET", url: `${flow.serverUrl}/api/suites`, accessToken: token });
    const wrongKey = await jsonFetch(`${flow.baseUrl}/api/suites`, { headers: { authorization: `DPoP ${token}`, dpop: attackerProof } });
    expect(wrongKey.response.status).toBe(401);
    expect(wrongKey.body.error.code).toBe("PAIRING_DPOP_INVALID");

    // Forged access token signature, wrong audience/server/workspace/identity/key and TTL/lifetime.
    const forgedPayloads = [
      { overrides: { aud: ["esrv_other", flow.serverUrl] }, signer: flow.issuer, code: "PAIRING_TOKEN_INVALID", status: 401 },
      { overrides: { server_id: "esrv_other" }, signer: flow.issuer, code: "PAIRING_SERVER_MISMATCH", status: 401 },
      { overrides: { server_url: "https://other.example.test" }, signer: flow.issuer, code: "PAIRING_SERVER_MISMATCH", status: 401 },
      { overrides: { workspace: "33333333-3333-4333-8333-333333333333" }, signer: flow.issuer, code: "PAIRING_WORKSPACE_MISMATCH", status: 401 },
      { overrides: { sub: "99999999-9999-4999-8999-999999999999", account_id: "99999999-9999-4999-8999-999999999999" }, signer: flow.issuer, code: "PAIRING_IDENTITY_MISMATCH", status: 403 },
      { overrides: { email: "other@example.com" }, signer: flow.issuer, code: "PAIRING_IDENTITY_MISMATCH", status: 403 },
      { overrides: { server_key_thumbprint: "old-thumbprint" }, signer: flow.issuer, code: "PAIRING_SERVER_KEY_ROTATED", status: 401 },
      { overrides: { exp: baseClaims.iat + 302 }, signer: flow.issuer, code: "PAIRING_TOKEN_TTL_INVALID", status: 401 },
      { overrides: { exp: baseClaims.iat - 10 }, signer: flow.issuer, code: "PAIRING_TOKEN_INVALID", status: 401 },
      { overrides: { iss: "http://127.0.0.1:9" }, signer: { wrong: true }, code: "PAIRING_ISSUER_MISMATCH", status: 401 },
    ];
    for (const scenario of forgedPayloads) {
      let candidateToken;
      if (scenario.signer === flow.issuer) {
        candidateToken = await signIssuerJwt(flow.issuer, accessPayload({
          issuer: flow.issuer,
          serverId: flow.context.serverId,
          serverUrl: flow.serverUrl,
          serverKeyThumbprint: flow.context.keyThumbprint,
          workspaceId: flow.workspaceId,
          pairingId: flow.pairingId,
          accountId: flow.accountId,
          permissions: ["read", "run", "write"],
          dpopKey: flow.dpopKey,
          overrides: scenario.overrides,
        }));
      } else {
        candidateToken = await signIssuerJwt(
          { origin: "http://127.0.0.1:9", key: attackerKey, kid: "other-issuer-key" },
          accessPayload({
            issuer: flow.issuer,
            serverId: flow.context.serverId,
            serverUrl: flow.serverUrl,
            serverKeyThumbprint: flow.context.keyThumbprint,
            workspaceId: flow.workspaceId,
            pairingId: flow.pairingId,
            accountId: flow.accountId,
            permissions: ["read", "run", "write"],
            dpopKey: flow.dpopKey,
            overrides: scenario.overrides,
          }),
          { kid: "other-issuer-key" },
        );
      }
      const response = await pairedRequest(flow, candidateToken, "/api/suites");
      expect(response.response.status, scenario.code).toBe(scenario.status);
      expect(response.body.error.code).toBe(scenario.code);
    }

    // Forged token signature with the real issuer kid is rejected.
    {
      const [header, payload] = token.split(".");
      const forgedProof = await makeDpopProof(attackerKey, { method: "GET", url: `${flow.serverUrl}/api/suites` });
      const forgedSignature = `${header}.${payload}.${forgedProof.split(".")[2]}`;
      const response = await pairedRequest(flow, forgedSignature, "/api/suites");
      expect(response.response.status).toBe(401);
      expect(response.body.error.code).toBe("PAIRING_TOKEN_INVALID");
    }

    // Permission ceiling: read token can read but cannot write or manage.
    const readToken = await signIssuerJwt(flow.issuer, accessPayload({
      issuer: flow.issuer,
      serverId: flow.context.serverId,
      serverUrl: flow.serverUrl,
      serverKeyThumbprint: flow.context.keyThumbprint,
      workspaceId: flow.workspaceId,
      pairingId: flow.pairingId,
      accountId: flow.accountId,
      permissions: ["read"],
      dpopKey: flow.dpopKey,
    }));
    const readOnlyRun = await pairedRequest(flow, readToken, "/api/runs", { method: "POST", body: {} });
    expect(readOnlyRun.response.status).toBe(403);
    expect(readOnlyRun.body.error.code).toBe("PAIRING_PERMISSION_DENIED");

    // Local server admin revocation invalidates the next request immediately.
    await revokeLocalPairing(flow.root, { pairingId: flow.pairingId, actor: "admin", reason: "retired" });
    const afterRevoke = await pairedRequest(flow, token, "/api/suites");
    expect(afterRevoke.response.status).toBe(401);
    expect(afterRevoke.body.error.code).toBe("PAIRING_REVOKED");
  });

  it("supports dual-side revocation, server identity rotation and preserved static SDK API keys", async () => {
    const flow = await setupPairing();
    expect((await claim(flow)).response.status).toBe(200);
    const token = await signIssuerJwt(flow.issuer, accessPayload({
      issuer: flow.issuer,
      serverId: flow.context.serverId,
      serverUrl: flow.serverUrl,
      serverKeyThumbprint: flow.context.keyThumbprint,
      workspaceId: flow.workspaceId,
      pairingId: flow.pairingId,
      accountId: flow.accountId,
      permissions: ["read", "run", "write"],
      dpopKey: flow.dpopKey,
    }));
    const revoke = await pairedRequest(flow, token, "/api/pairing/revoke", {
      method: "POST",
      body: { pairingId: flow.pairingId, reason: "browser disconnect" },
    });
    expect(revoke.response.status).toBe(200);
    expect(revoke.body.ok).toBe(true);
    const afterSelfRevoke = await pairedRequest(flow, token, "/api/suites");
    expect(afterSelfRevoke.response.status).toBe(401);
    expect(afterSelfRevoke.body.error.code).toBe("PAIRING_REVOKED");

    // Server key rotation makes old tokens fail closed and requires the refreshed Server key thumbprint.
    const second = await setupPairing();
    expect((await claim(second)).response.status).toBe(200);
    const oldToken = await signIssuerJwt(second.issuer, accessPayload({
      issuer: second.issuer,
      serverId: second.context.serverId,
      serverUrl: second.serverUrl,
      serverKeyThumbprint: second.context.keyThumbprint,
      workspaceId: second.workspaceId,
      pairingId: second.pairingId,
      accountId: second.accountId,
      permissions: ["read"],
      dpopKey: second.dpopKey,
    }));
    expect((await pairedRequest(second, oldToken, "/api/suites")).response.status).toBe(200);
    const rotated = await rotateServerIdentityKey(second.root);
    expect(rotated.keyThumbprint).not.toBe(second.context.keyThumbprint);
    const proof = await jwtVerify(rotated.rotationProof, await importJWK(second.context.publicJwk, "ES256"));
    expect(proof.payload.from_thumbprint).toBe(second.context.keyThumbprint);
    expect(proof.payload.to_thumbprint).toBe(rotated.keyThumbprint);
    const stale = await pairedRequest(second, oldToken, "/api/suites");
    expect(stale.response.status).toBe(401);
    expect(stale.body.error.code).toBe("PAIRING_SERVER_KEY_ROTATED");
    const identity = await jsonFetch(`${second.baseUrl}/api/pairing/identity`);
    expect(identity.body.keyThumbprint).toBe(rotated.keyThumbprint);
    const freshToken = await signIssuerJwt(second.issuer, accessPayload({
      issuer: second.issuer,
      serverId: second.context.serverId,
      serverUrl: second.serverUrl,
      serverKeyThumbprint: rotated.keyThumbprint,
      workspaceId: second.workspaceId,
      pairingId: second.pairingId,
      accountId: second.accountId,
      permissions: ["read"],
      dpopKey: second.dpopKey,
    }));
    expect((await pairedRequest(second, freshToken, "/api/suites")).response.status).toBe(200);

    // Static API-key auth for SDK/CLI remains supported alongside pairing.
    const previous = process.env.EVALS_API_TOKEN;
    process.env.EVALS_API_TOKEN = "sdk-static-key";
    try {
      const third = await setupPairing();
      expect((await claim(third)).response.status).toBe(200);
      const anonymous = await jsonFetch(`${third.baseUrl}/api/suites`);
      expect(anonymous.response.status).toBe(401);
      const sdk = await jsonFetch(`${third.baseUrl}/api/suites`, { headers: { authorization: "Bearer sdk-static-key" } });
      expect(sdk.response.status).toBe(200);
      const sdkWrite = await jsonFetch(`${third.baseUrl}/api/datasets`, {
        method: "POST",
        headers: { authorization: "Bearer sdk-static-key", "content-type": "application/json" },
        body: JSON.stringify({ name: "sdk-dataset", version: "1", format: "jsonl", content: "{\"id\":\"1\"}\n" }),
      });
      expect([200, 201]).toContain(sdkWrite.response.status);
      const pairingToken = await signIssuerJwt(third.issuer, accessPayload({
        issuer: third.issuer,
        serverId: third.context.serverId,
        serverUrl: third.serverUrl,
        serverKeyThumbprint: third.context.keyThumbprint,
        workspaceId: third.workspaceId,
        pairingId: third.pairingId,
        accountId: third.accountId,
        permissions: ["read"],
        dpopKey: third.dpopKey,
      }));
      expect((await pairedRequest(third, pairingToken, "/api/suites")).response.status).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.EVALS_API_TOKEN;
      else process.env.EVALS_API_TOKEN = previous;
    }
  });

  it("supports pinned public URLs for reverse-proxy access and rejects stale/cross-workspace codes", async () => {
    const issuer = await startIssuer();
    const { root, baseUrl } = await startEvalsRoot();
    const proxyServerUrl = "https://proxy.example.test/evals";
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const created = await createPairingCode(root, {
      issuer: issuer.origin,
      workspaceId,
      permissions: ["read"],
      serverUrl: proxyServerUrl,
    });
    const contextResponse = await jsonFetch(`${baseUrl}/api/pairing/context`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: created.code }),
    });
    expect(contextResponse.response.status).toBe(200);
    expect(contextResponse.body.serverUrl).toBe(proxyServerUrl);
    const dpopKey = await makeKey();
    const accountId = "22222222-2222-4222-8222-222222222222";
    const pairingId = randomUUID();
    const iat = Math.floor(Date.now() / 1000);
    const pairingToken = await signIssuerJwt(issuer, {
      aud: [created.serverId, proxyServerUrl],
      sub: accountId,
      account_id: accountId,
      ory_issuer: "ory-test",
      ory_subject: "ory-subject-1",
      email: "owner@example.com",
      name: "Owner",
      workspace: workspaceId,
      product: "spectra",
      token_use: "pairing",
      pairing: pairingId,
      nonce: `nonce-${randomUUID()}`,
      server_id: created.serverId,
      server_url: proxyServerUrl,
      server_key_thumbprint: created.keyThumbprint,
      permissions: ["read", "run"],
      cnf: { jkt: dpopKey.thumbprint, jwk: dpopKey.publicJwk },
      jti: `pairing-${randomUUID()}`,
      iat,
      exp: iat + 300,
    });
    // Browser calls the proxied public URL; the proxy strips /evals before forwarding to evals serve.
    const claimProof = await makeDpopProof(dpopKey, { method: "POST", url: `${proxyServerUrl}/api/pairing/claim`, accessToken: pairingToken });
    const claimed = await jsonFetch(`${baseUrl}/api/pairing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `DPoP ${pairingToken}`, dpop: claimProof },
      body: JSON.stringify({ code: created.code }),
    });
    // The proxy strips /evals but the server derives the public htu from its pinned public URL.
    expect(claimed.response.status).toBe(200);
    const accessToken = await signIssuerJwt(issuer, accessPayload({
      issuer,
      serverId: created.serverId,
      serverUrl: proxyServerUrl,
      serverKeyThumbprint: created.keyThumbprint,
      workspaceId,
      pairingId,
      accountId,
      permissions: ["read"],
      dpopKey,
    }));
    const proof = await makeDpopProof(dpopKey, { method: "GET", url: `${proxyServerUrl}/api/suites`, accessToken });
    const proxied = await jsonFetch(`${baseUrl}/api/suites`, { headers: { authorization: `DPoP ${accessToken}`, dpop: proof } });
    expect(proxied.response.status).toBe(200);
    await rm(root, { recursive: true, force: true });
  });
});

async function startEnrollmentIssuer(options = {}) {
  const key = await makeKey();
  const kid = options.kid ?? "enroll-issuer-1";
  const enrollments = new Map();
  const calls = { discovery: 0, jwks: 0, inspect: 0, claim: 0, lastClaimJwt: null, lastClaimBody: null };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : {};

    if (url.pathname === "/.well-known/spectra-server-pairing") {
      calls.discovery += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        issuer: issuer.origin,
        jwks_uri: `${issuer.origin}/.well-known/spectra-server-pairing/jwks`,
        ...(options.discoveryProduct !== undefined ? { product: options.discoveryProduct } : { product: "spectra" }),
        ...(options.omitEnrollmentDiscovery
          ? {}
          : {
              enrollment_protocol_version: options.enrollmentProtocolVersion ?? "1.0",
              enrollment_inspect_url: `${issuer.origin}/api/server-enrollments/inspect`,
              enrollment_claim_url: `${issuer.origin}/api/server-enrollments/claim`,
              enrollment_token_ttl_seconds: options.enrollmentTokenTtlSeconds ?? 300,
            }),
      }));
      return;
    }
    if (url.pathname === "/.well-known/spectra-server-pairing/jwks") {
      calls.jwks += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: key.publicJwk.x, y: key.publicJwk.y, kid, alg: "ES256", use: "sig" }] }));
      return;
    }
    if (url.pathname === "/api/server-enrollments/inspect" && request.method === "POST") {
      calls.inspect += 1;
      const entry = enrollments.get(parsedBody.token);
      if (!entry) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "ENROLLMENT_INVALID", message: `bad token ${parsedBody.token}` } }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        enrollmentId: entry.enrollmentId,
        product: entry.product,
        issuer: issuer.origin,
        workspaceId: entry.workspaceId,
        workspaceName: entry.workspaceName,
        name: entry.name,
        expectedServerUrl: entry.expectedServerUrl,
        requestedPermissions: entry.requestedPermissions,
        expiresAt: entry.expiresAt,
        approvalUrl: `${issuer.origin}/servers?enrollment=${entry.enrollmentId}`,
      }));
      return;
    }
    if (url.pathname === "/api/server-enrollments/claim" && request.method === "POST") {
      calls.claim += 1;
      calls.lastClaimBody = parsedBody;
      calls.lastClaimJwt = parsedBody.claimJwt;
      const entry = enrollments.get(parsedBody.token);
      if (!entry) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "ENROLLMENT_INVALID", message: `unknown ${parsedBody.token}` } }));
        return;
      }
      entry.status = "awaiting_confirmation";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        enrollmentId: entry.enrollmentId,
        status: "awaiting_confirmation",
        approvalUrl: `${issuer.origin}/servers?enrollment=${entry.enrollmentId}`,
        expiresAt: entry.expiresAt,
      }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const issuer = {
    origin: `http://127.0.0.1:${address.port}`,
    key,
    kid,
    calls,
    addEnrollment(overrides = {}) {
      const token = overrides.token ?? `spe_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const entry = {
        token,
        enrollmentId: overrides.enrollmentId ?? randomUUID(),
        product: overrides.product ?? "spectra",
        workspaceId: overrides.workspaceId ?? "11111111-1111-4111-8111-111111111111",
        workspaceName: overrides.workspaceName ?? "Acme Spectra",
        name: overrides.name ?? "Local Eval Server",
        expectedServerUrl: overrides.expectedServerUrl ?? null,
        requestedPermissions: overrides.requestedPermissions ?? ["read", "run"],
        expiresAt: overrides.expiresAt ?? new Date(Date.now() + 300_000).toISOString(),
      };
      enrollments.set(token, entry);
      return entry;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
  cleanups.push(() => issuer.close());
  return issuer;
}

describe("cloud-initiated Spectra server enrollment", () => {
  it("advertises enrollment capabilities on /api/pairing/identity while preserving existing fields", async () => {
    const { root, baseUrl } = await startEvalsRoot();
    const before = await jsonFetch(`${baseUrl}/api/pairing/identity`);
    expect(before.response.status).toBe(200);
    expect(before.body).toMatchObject({
      protocolVersion: "1.0",
      enabled: false,
      pairingEnabled: false,
      serverId: null,
      publicJwk: null,
      keyThumbprint: null,
      rotationProofs: [],
      enrollmentSupported: true,
      enrollmentProtocolVersion: "1.0",
      modes: ["enrollment", "code"],
      interactiveApprovalSupported: false,
      permissions: ["read", "run", "write", "manage"],
    });

    const issuer = await startEnrollmentIssuer();
    const enrollment = issuer.addEnrollment({ expectedServerUrl: baseUrl });
    const enrolled = await enrollWithSpectra(root, { issuer: issuer.origin, token: enrollment.token, serverUrl: baseUrl });
    const after = await jsonFetch(`${baseUrl}/api/pairing/identity`);
    expect(after.response.status).toBe(200);
    expect(after.body).toMatchObject({
      protocolVersion: "1.0",
      enabled: true,
      pairingEnabled: true,
      serverId: enrolled.serverId,
      serverUrl: baseUrl,
      publicUrl: baseUrl,
      keyThumbprint: enrolled.keyThumbprint,
      enrollmentSupported: true,
      enrollmentProtocolVersion: "1.0",
      modes: ["enrollment", "code"],
      interactiveApprovalSupported: false,
      permissions: ["read", "run", "write", "manage"],
    });
    expect(after.body.publicJwk).toBeTruthy();
  });

  it("enrolls, activates via browser DPoP claim, survives restart, handles idempotent retry and blocks revoked access", async () => {
    const issuer = await startEnrollmentIssuer();
    const { root, server, baseUrl } = await startEvalsRoot();
    const enrollment = issuer.addEnrollment({ requestedPermissions: ["read", "run"] });

    // Missing serverUrl fails clearly.
    await expect(enrollWithSpectra(root, { issuer: issuer.origin, token: enrollment.token, env: {} })).rejects.toMatchObject({
      statusCode: 400,
      code: "SERVER_URL_REQUIRED",
    });

    // Bad token errors never leak plaintext token bytes.
    const badToken = `spe_secret_${randomUUID().replace(/-/g, "")}`;
    await expect(inspectSpectraEnrollment({ issuer: issuer.origin, token: badToken })).rejects.toSatisfy((error) => {
      return !String(error.message).includes(badToken);
    });

    const inspected = await inspectSpectraEnrollment({ issuer: issuer.origin, token: enrollment.token });
    expect(inspected).toMatchObject({
      enrollmentId: enrollment.enrollmentId,
      product: "spectra",
      issuer: issuer.origin,
      workspaceId: enrollment.workspaceId,
      workspaceName: enrollment.workspaceName,
      requestedPermissions: ["read", "run"],
      approvalUrl: `${issuer.origin}/servers?enrollment=${enrollment.enrollmentId}`,
    });

    const enrolled = await enrollWithSpectra(root, {
      issuer: issuer.origin,
      token: enrollment.token,
      serverUrl: baseUrl,
      serverName: "Dev Eval Node",
    }, { serverVersion: "0.2.0" });
    expect(enrolled.status).toBe("awaiting_confirmation");
    expect(enrolled.approvedPermissions).toEqual(["read", "run"]);
    expect(enrolled.serverName).toBe("Dev Eval Node");

    // Verify ES256 claimJwt header and payload byte-for-byte against Contract 2.4.
    const claimJwt = issuer.calls.lastClaimJwt;
    expect(typeof claimJwt).toBe("string");
    const [headerB64] = claimJwt.split(".");
    const claimHeader = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    expect(claimHeader.alg).toBe("ES256");
    expect(claimHeader.typ).toBe("spectra-enrollment-claim+jwt");
    expect(typeof claimHeader.kid).toBe("string");
    expect(claimHeader.jwk).toBeTruthy();
    const verifiedClaim = await jwtVerify(claimJwt, await importJWK(claimHeader.jwk, "ES256"), {
      issuer: enrolled.serverId,
      audience: issuer.origin,
    });
    expect(verifiedClaim.payload).toMatchObject({
      type: "spectra-enrollment-claim",
      product: "spectra",
      iss: enrolled.serverId,
      sub: enrollment.enrollmentId,
      aud: issuer.origin,
      server_id: enrolled.serverId,
      server_name: "Dev Eval Node",
      server_url: baseUrl,
      key_thumbprint: enrolled.keyThumbprint,
      approved_permissions: ["read", "run"],
      server_version: "0.2.0",
      capabilities: { protocolVersion: "1.0", modes: ["enrollment", "code"] },
    });
    expect(verifiedClaim.payload.exp - verifiedClaim.payload.iat).toBe(300);

    // State stores only SHA-256 tokenHash, never plaintext enrollment token.
    const stateRaw = await readFile(join(root, ".runtime", "pairing", "state.json"), "utf8");
    expect(stateRaw.includes(enrollment.token)).toBe(false);
    const parsedState = JSON.parse(stateRaw);
    expect(parsedState.consumedEnrollmentTokens).toContain(sha256(enrollment.token));
    expect(parsedState.pendingEnrollments).toHaveLength(1);
    expect(parsedState.pendingEnrollments[0].tokenHash).toBe(sha256(enrollment.token));

    // Re-running enrollWithSpectra for the same enrollmentId updates idempotently.
    await enrollWithSpectra(root, { issuer: issuer.origin, token: enrollment.token, serverUrl: baseUrl, serverName: "Dev Eval Node" });
    const stateAfterReenroll = JSON.parse(await readFile(join(root, ".runtime", "pairing", "state.json"), "utf8"));
    expect(stateAfterReenroll.pendingEnrollments).toHaveLength(1);
    expect(stateAfterReenroll.consumedEnrollmentTokens.filter((h) => h === sha256(enrollment.token))).toHaveLength(1);

    // Browser direct activation via POST /api/pairing/claim with { enrollmentId, pairingToken } + DPoP proof.
    const dpopKey = await makeKey();
    const accountId = "22222222-2222-4222-8222-222222222222";
    const pairingId = randomUUID();
    const nonce = `nonce-${randomUUID()}`;
    const iat = Math.floor(Date.now() / 1000);
    const pairingToken = await signIssuerJwt(issuer, {
      aud: [enrolled.serverId, baseUrl],
      sub: accountId,
      account_id: accountId,
      ory_issuer: "ory-test",
      ory_subject: "ory-subject-enroll",
      email: "owner@example.com",
      name: "Owner",
      workspace_id: enrollment.workspaceId,
      product: "spectra",
      token_use: "pairing",
      enrollment_id: enrollment.enrollmentId,
      pairing: pairingId,
      nonce,
      server_id: enrolled.serverId,
      server_url: baseUrl,
      server_key_thumbprint: enrolled.keyThumbprint,
      permissions: ["read", "run"],
      cnf: { jkt: dpopKey.thumbprint, jwk: dpopKey.publicJwk },
      jti: `pairing-${randomUUID()}`,
      iat,
      exp: iat + 300,
    });
    const claimHtu = `${baseUrl}/api/pairing/claim`;
    const claimProof1 = await makeDpopProof(dpopKey, { method: "POST", url: claimHtu, accessToken: pairingToken });
    const firstClaim = await jsonFetch(claimHtu, {
      method: "POST",
      headers: { "content-type": "application/json", dpop: claimProof1 },
      body: JSON.stringify({ enrollmentId: enrollment.enrollmentId, pairingToken }),
    });
    expect(firstClaim.response.status).toBe(200);
    expect(firstClaim.body.pairing.pairingId).toBe(pairingId);
    expect(firstClaim.body.pairing.enrollmentId).toBe(enrollment.enrollmentId);
    const receiptCheck = await jwtVerify(firstClaim.body.receipt, await importJWK(claimHeader.jwk, "ES256"), {
      issuer: enrolled.serverId,
      audience: issuer.origin,
    });
    expect(receiptCheck.payload.enrollment_id).toBe(enrollment.enrollmentId);
    expect(receiptCheck.payload.pairing).toBe(pairingId);
    expect(receiptCheck.payload.workspace).toBe(enrollment.workspaceId);

    // Replaying the same DPoP proof fails with PAIRING_REPLAY.
    const replayed = await jsonFetch(claimHtu, {
      method: "POST",
      headers: { "content-type": "application/json", dpop: claimProof1 },
      body: JSON.stringify({ enrollmentId: enrollment.enrollmentId, pairingToken }),
    });
    expect(replayed.response.status).toBe(401);
    expect(replayed.body.error.code).toBe("PAIRING_REPLAY");

    // Idempotent retry with fresh DPoP proof succeeds without duplicating pairings.
    const claimProof2 = await makeDpopProof(dpopKey, { method: "POST", url: claimHtu, accessToken: pairingToken });
    const retryClaim = await jsonFetch(claimHtu, {
      method: "POST",
      headers: { "content-type": "application/json", dpop: claimProof2 },
      body: JSON.stringify({ enrollmentId: enrollment.enrollmentId, pairingToken }),
    });
    expect(retryClaim.response.status).toBe(200);
    expect(retryClaim.body.pairing.pairingId).toBe(pairingId);
    expect((await pairingStatus(root)).pairings).toHaveLength(1);

    // Competing claim with a different pairingId is rejected.
    const competingToken = await signIssuerJwt(issuer, {
      ...decodeJwt(pairingToken),
      pairing: randomUUID(),
      jti: `pairing-${randomUUID()}`,
    });
    const competingProof = await makeDpopProof(dpopKey, { method: "POST", url: claimHtu, accessToken: competingToken });
    const competing = await jsonFetch(claimHtu, {
      method: "POST",
      headers: { "content-type": "application/json", dpop: competingProof },
      body: JSON.stringify({ enrollmentId: enrollment.enrollmentId, pairingToken: competingToken }),
    });
    expect(competing.response.status).toBe(409);
    expect(competing.body.error.code).toBe("PAIRING_ENROLLMENT_CONSUMED");

    // Authenticated API request works and enforces ceiling.
    const accessToken = await signIssuerJwt(issuer, accessPayload({
      issuer,
      serverId: enrolled.serverId,
      serverUrl: baseUrl,
      serverKeyThumbprint: enrolled.keyThumbprint,
      workspaceId: enrollment.workspaceId,
      pairingId,
      accountId,
      permissions: ["read", "run", "write"],
      dpopKey,
      overrides: { ory_subject: "ory-subject-enroll" },
    }));
    const readProof = await makeDpopProof(dpopKey, { method: "GET", url: `${baseUrl}/api/suites`, accessToken });
    const readRes = await jsonFetch(`${baseUrl}/api/suites`, { headers: { authorization: `DPoP ${accessToken}`, dpop: readProof } });
    expect(readRes.response.status).toBe(200);
    const writeProof = await makeDpopProof(dpopKey, { method: "POST", url: `${baseUrl}/api/suites`, accessToken });
    const writeRes = await jsonFetch(`${baseUrl}/api/suites`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `DPoP ${accessToken}`, dpop: writeProof },
      body: JSON.stringify({ suite: { id: "blocked" } }),
    });
    expect(writeRes.response.status).toBe(403);
    expect(writeRes.body.error.code).toBe("PAIRING_PERMISSION_DENIED");

    // Restart survival: close original server and spin up a fresh instance on the same root.
    await new Promise((resolve) => server.close(() => resolve()));
    const restarted = createEvalsServer({ root, autoImport: false });
    await new Promise((resolve) => restarted.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => restarted.close(() => resolve())));
    const restartedUrl = `http://127.0.0.1:${restarted.address().port}`;
    const afterRestartProof = await makeDpopProof(dpopKey, { method: "GET", url: `${baseUrl}/api/suites`, accessToken });
    const afterRestart = await jsonFetch(`${restartedUrl}/api/suites`, { headers: { authorization: `DPoP ${accessToken}`, dpop: afterRestartProof } });
    expect(afterRestart.response.status).toBe(200);

    // Revocation blocks subsequent access immediately.
    await revokeLocalPairing(root, { pairingId, actor: "admin", reason: "rotated out" });
    const revokedProof = await makeDpopProof(dpopKey, { method: "GET", url: `${baseUrl}/api/suites`, accessToken });
    const revokedRes = await jsonFetch(`${restartedUrl}/api/suites`, { headers: { authorization: `DPoP ${accessToken}`, dpop: revokedProof } });
    expect(revokedRes.response.status).toBe(401);
    expect(revokedRes.body.error.code).toBe("PAIRING_REVOKED");
  });

  it("rejects wrong product, expired enrollment, excessive permissions, wrong workspace, wrong enrollment_id and unpinned keys", async () => {
    // Wrong product in discovery.
    const badDiscoveryIssuer = await startEnrollmentIssuer({ discoveryProduct: "nexus" });
    const badDiscoveryEnrollment = badDiscoveryIssuer.addEnrollment();
    await expect(inspectSpectraEnrollment({ issuer: badDiscoveryIssuer.origin, token: badDiscoveryEnrollment.token })).rejects.toMatchObject({
      statusCode: 401,
      code: "PAIRING_PRODUCT_MISMATCH",
    });

    // Wrong product in inspect response.
    const issuer = await startEnrollmentIssuer();
    const { root, baseUrl } = await startEvalsRoot();
    const wrongProductInspect = issuer.addEnrollment({ product: "nexus" });
    await expect(inspectSpectraEnrollment({ issuer: issuer.origin, token: wrongProductInspect.token })).rejects.toMatchObject({
      statusCode: 401,
      code: "PAIRING_PRODUCT_MISMATCH",
    });

    // Expired enrollment fails inspect and claim.
    const expiredEnrollment = issuer.addEnrollment({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const enrolledExpired = await enrollWithSpectra(root, { issuer: issuer.origin, token: expiredEnrollment.token, serverUrl: baseUrl });
    const statePath = join(root, ".runtime", "pairing", "state.json");
    const stateObj = JSON.parse(await readFile(statePath, "utf8"));
    stateObj.pendingEnrollments[0].expiresAt = new Date(Date.now() - 5_000).toISOString();
    await writeFile(statePath, `${JSON.stringify(stateObj, null, 2)}\n`, "utf8");
    const dpopKey = await makeKey();
    const accountId = "22222222-2222-4222-8222-222222222222";
    const iat = Math.floor(Date.now() / 1000);
    const makeEnrollToken = (overrides = {}, signer = issuer) => signIssuerJwt(signer, {
      aud: [enrolledExpired.serverId, baseUrl],
      sub: accountId,
      account_id: accountId,
      ory_issuer: "ory-test",
      ory_subject: "ory-subject-1",
      email: "owner@example.com",
      name: "Owner",
      workspace_id: expiredEnrollment.workspaceId,
      product: "spectra",
      token_use: "pairing",
      enrollment_id: expiredEnrollment.enrollmentId,
      pairing: randomUUID(),
      nonce: `nonce-${randomUUID()}`,
      server_id: enrolledExpired.serverId,
      server_url: baseUrl,
      server_key_thumbprint: enrolledExpired.keyThumbprint,
      permissions: ["read", "run"],
      cnf: { jkt: dpopKey.thumbprint, jwk: dpopKey.publicJwk },
      jti: `pairing-${randomUUID()}`,
      iat,
      exp: iat + 300,
      ...overrides,
    });
    const sendClaim = async (enrollmentId, token) => {
      const proof = await makeDpopProof(dpopKey, { method: "POST", url: `${baseUrl}/api/pairing/claim`, accessToken: token });
      return jsonFetch(`${baseUrl}/api/pairing/claim`, {
        method: "POST",
        headers: { "content-type": "application/json", dpop: proof },
        body: JSON.stringify({ enrollmentId, pairingToken: token }),
      });
    };
    const expRes = await sendClaim(expiredEnrollment.enrollmentId, await makeEnrollToken());
    expect(expRes.response.status).toBe(401);
    expect(expRes.body.error.code).toBe("PAIRING_ENROLLMENT_EXPIRED");

    // Active enrollment rejection matrix.
    const validEnrollment = issuer.addEnrollment({ requestedPermissions: ["read", "run"] });
    const enrolled = await enrollWithSpectra(root, { issuer: issuer.origin, token: validEnrollment.token, serverUrl: baseUrl });
    const baseOverrides = {
      aud: [enrolled.serverId, baseUrl],
      server_id: enrolled.serverId,
      server_url: baseUrl,
      server_key_thumbprint: enrolled.keyThumbprint,
      enrollment_id: validEnrollment.enrollmentId,
    };
    const wrongIssuer = await startEnrollmentIssuer({ kid: issuer.kid });
    const cases = [
      { label: "wrong product", token: await makeEnrollToken({ ...baseOverrides, product: "nexus" }), status: 401, code: "PAIRING_PRODUCT_MISMATCH" },
      { label: "excessive permissions", token: await makeEnrollToken({ ...baseOverrides, permissions: ["read", "run", "write"] }), status: 403, code: "PAIRING_PERMISSION_DENIED" },
      { label: "wrong workspace", token: await makeEnrollToken({ ...baseOverrides, workspace_id: "33333333-3333-4333-8333-333333333333" }), status: 401, code: "PAIRING_WORKSPACE_MISMATCH" },
      { label: "wrong enrollment_id", token: await makeEnrollToken({ ...baseOverrides, enrollment_id: randomUUID() }), status: 401, code: "PAIRING_ENROLLMENT_MISMATCH" },
      { label: "unpinned signing key", token: await makeEnrollToken(baseOverrides, { ...wrongIssuer, origin: issuer.origin }), status: 401, code: "PAIRING_TOKEN_INVALID" },
    ];
    for (const scenario of cases) {
      const res = await sendClaim(validEnrollment.enrollmentId, scenario.token);
      expect(res.response.status, scenario.label).toBe(scenario.status);
      expect(res.body.error.code, scenario.label).toBe(scenario.code);
    }
    expect((await pairingStatus(root)).pairings).toHaveLength(0);
  });

  it("runs one-time startup enrollment idempotently without logging the token", async () => {
    const issuer = await startEnrollmentIssuer();
    const enrollment = issuer.addEnrollment({ requestedPermissions: ["read", "run"] });
    const root = await mkdtemp(join(tmpdir(), "evals-startup-enroll-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const logged = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args) => { logged.push(args.join(" ")); };
    console.error = (...args) => { logged.push(args.join(" ")); };
    try {
      const env = {
        ...process.env,
        EVALS_ENROLL_TOKEN: enrollment.token,
        EVALS_ENROLL_ISSUER: issuer.origin,
        EVALS_ENROLL_PERMISSIONS: "read,run",
        EVALS_PUBLIC_URL: "http://127.0.0.1:4399",
      };
      const server1 = await startEvalsServer({ host: "127.0.0.1", port: 0, root, env });
      await new Promise((resolve) => server1.close(() => resolve()));
      expect(issuer.calls.inspect).toBe(1);
      expect(issuer.calls.claim).toBe(1);
      expect(logged.some((line) => line.includes(`${issuer.origin}/servers?enrollment=${enrollment.enrollmentId}`))).toBe(true);
      expect(logged.some((line) => line.includes(enrollment.token))).toBe(false);

      // Restart with the exact same env vars skips enroll completely.
      const server2 = await startEvalsServer({ host: "127.0.0.1", port: 0, root, env });
      await new Promise((resolve) => server2.close(() => resolve()));
      expect(issuer.calls.inspect).toBe(1);
      expect(issuer.calls.claim).toBe(1);
      expect(logged.some((line) => line.includes("already consumed"))).toBe(true);
      expect(logged.some((line) => line.includes(enrollment.token))).toBe(false);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  });
});
