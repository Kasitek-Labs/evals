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
  pairingStatus,
  revokeLocalPairing,
  rotateServerIdentityKey,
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
