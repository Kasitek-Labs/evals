import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign as signBytes, timingSafeEqual, verify as verifyBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calculateJwkThumbprint, compactVerify, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";

/**
 * Secure server pairing for standalone Spectra.
 *
 * The evaluation server never trusts assertions supplied by a browser or an
 * arbitrary token issuer. Every pairing code is admin-approved for one exact
 * issuer, workspace, server identity and local permission ceiling. Tokens are
 * short-lived ES256 JWTs issued by the pinned Spectra pairing issuer and are
 * sender-constrained to a browser-held, non-extractable DPoP key (RFC 9449).
 *
 * Local state never stores pairing codes, access tokens or the Spectra issuer
 * private key. The evaluation server identity private key stays on this host
 * only; the paired backend stores only its public JWK.
 */

export const PAIRING_PROTOCOL_VERSION = "1.0";
export const PAIRING_PERMISSIONS = Object.freeze(["read", "run", "write", "manage"]);
export const MAX_PAIRING_TOKEN_TTL_SECONDS = 300;
export const MAX_ENROLLMENT_TOKEN_TTL_SECONDS = 300;
export const MAX_PAIRING_CODE_TTL_SECONDS = 600;
export const DEFAULT_PAIRING_CODE_TTL_SECONDS = 300;
export const DPOP_MAX_AGE_SECONDS = 120;
export const DPOP_CLOCK_SKEW_SECONDS = 15;
export const PAIRING_DISCOVERY_PATH = "/.well-known/spectra-server-pairing";
export const PAIRING_JWKS_PATH = "/.well-known/spectra-server-pairing/jwks";
export const ENROLLMENT_CLAIM_TYP = "spectra-enrollment-claim+jwt";
export const ENROLLMENT_TOKEN_PREFIX = "spe_";
export const DEFAULT_SERVER_VERSION = "0.2.0";
const MAX_PENDING_ENROLLMENTS = 100;
const MAX_CONSUMED_ENROLLMENT_TOKENS = 500;
const EXPIRED_ENROLLMENT_RETENTION_MS = 60 * 60_000;
const CONSUMED_ENROLLMENT_RETENTION_MS = 24 * 60 * 60_000;

export class PairingError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = "PairingError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function normalizePairingPermissions(value) {
  let entries;
  if (typeof value === "string") {
    entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
  } else if (Array.isArray(value)) {
    entries = value.map((entry) => String(entry).trim()).filter(Boolean);
  } else {
    throw new PairingError(400, "PAIRING_PERMISSIONS_INVALID", "permissions must be a permission name or comma-separated list");
  }
  if (entries.length === 0) {
    throw new PairingError(400, "PAIRING_PERMISSIONS_INVALID", "at least one permission is required");
  }
  let highest = -1;
  for (const entry of entries) {
    const index = PAIRING_PERMISSIONS.indexOf(entry);
    if (index < 0) {
      throw new PairingError(400, "PAIRING_PERMISSIONS_INVALID", `unknown permission "${entry}" (expected ${PAIRING_PERMISSIONS.join(", ")})`);
    }
    highest = Math.max(highest, index);
  }
  return PAIRING_PERMISSIONS.slice(0, highest + 1);
}

export function intersectPermissions(left, right) {
  const rightSet = new Set(right);
  return PAIRING_PERMISSIONS.filter((permission) => left.includes(permission) && rightSet.has(permission));
}

export function isPermissionSubset(permissions, ceiling) {
  return permissions.every((permission) => ceiling.includes(permission));
}

/**
 * Map every /api/* route to the minimum local permission it needs. Unknown
 * routes default closed (mutation -> write, read -> read) so new routes cannot
 * accidentally bypass the local ceiling.
 */
export function requiredPermissionFor(method, pathname) {
  const verb = String(method ?? "GET").toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return "read";
  const path = String(pathname ?? "");
  if (
    (path === "/api/runs" && verb === "POST")
    || (/^\/api\/runs\/[^/]+\/stop$/.test(path) && verb === "POST")
    || (/^\/api\/runs\/[^/]+\/confirm$/.test(path) && verb === "POST")
    || (/^\/api\/profiles\/[^/]+\/run$/.test(path) && verb === "POST")
    || (/^\/api\/agent-profiles\/[^/]+\/run$/.test(path) && verb === "POST")
    || (path === "/api/plan-executions" && verb === "POST")
    || (/^\/api\/plan-executions\/[^/]+\/(cancel|resume|rerun)$/.test(path) && verb === "POST")
  ) {
    return "run";
  }
  if (
    path === "/api/connections/oauth/start"
    || path.startsWith("/api/settings/")
    || path === "/api/connections" && verb !== "GET"
    || path.startsWith("/api/connections/")
    || path === "/api/workspace-connections" && verb !== "GET"
    || path.startsWith("/api/workspace-connections/")
    || path.startsWith("/api/environment-host/")
    || path === "/api/runtimes/start"
    || /^\/api\/runtimes\/[^/]+\/stop$/.test(path)
  ) {
    return "manage";
  }
  if (
    (path === "/api/suites/plan" && verb === "POST")
    || (path === "/api/suites/readiness" && verb === "POST")
    || (/^\/api\/suites\/[^/]+\/readiness$/.test(path) && verb === "POST")
    || (path === "/api/targets/preview" && verb === "POST")
    || (path === "/api/datasets/preview" && verb === "POST")
    || (path === "/api/compare" && verb === "POST")
    || (path === "/api/validate" && verb === "POST")
    || (path === "/api/pairing/revoke" && verb === "POST")
    || (path === "/api/agent-profiles/validate" && verb === "POST")
    || (path === "/api/regression-plans/validate" && verb === "POST")
    || (path === "/api/regression-plans/preview" && verb === "POST")
    || (path === "/api/environments/preflight" && verb === "POST")
    || (/^\/api\/environments\/[^/]+\/preflight$/.test(path) && verb === "POST")
    || (/^\/api\/agent-profiles\/[^/]+\/preflight-revision$/.test(path) && verb === "POST")
  ) {
    return "read";
  }
  return "write";
}

export function pairingDirectory(root) {
  return join(root, ".runtime", "pairing");
}

export function pairingStatePath(root) {
  return join(pairingDirectory(root), "state.json");
}

export function pairingLockPath(root) {
  return join(pairingDirectory(root), "state.lock");
}

function defaultState() {
  return {
    schemaVersion: PAIRING_PROTOCOL_VERSION,
    enabled: false,
    serverId: null,
    serverName: "Spectra evaluation server",
    publicUrl: null,
    identity: null,
    rotationProofs: [],
    pendingCodes: [],
    pendingEnrollments: [],
    consumedEnrollmentTokens: [],
    pairings: [],
    replay: [],
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  return {
    ...base,
    ...raw,
    schemaVersion: PAIRING_PROTOCOL_VERSION,
    rotationProofs: Array.isArray(raw.rotationProofs) ? raw.rotationProofs : [],
    pendingCodes: Array.isArray(raw.pendingCodes) ? raw.pendingCodes : [],
    pendingEnrollments: Array.isArray(raw.pendingEnrollments) ? raw.pendingEnrollments : [],
    consumedEnrollmentTokens: Array.isArray(raw.consumedEnrollmentTokens)
      ? raw.consumedEnrollmentTokens.filter((entry) => typeof entry === "string" && /^[0-9a-f]{64}$/i.test(entry))
      : [],
    pairings: Array.isArray(raw.pairings) ? raw.pairings : [],
    replay: Array.isArray(raw.replay) ? raw.replay : [],
  };
}

export async function loadPairingState(root) {
  try {
    const raw = await readFile(pairingStatePath(root), "utf8");
    return normalizeState(JSON.parse(raw));
  } catch (error) {
    if (error && error.code === "ENOENT") return defaultState();
    throw new PairingError(500, "PAIRING_STATE_UNREADABLE", "Pairing state could not be read");
  }
}

async function writePairingState(root, state) {
  const dir = pairingDirectory(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try { await chmod(dir, 0o700); } catch { /* best effort */ }
  const target = pairingStatePath(root);
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try { await chmod(temp, 0o600); } catch { /* best effort */ }
  await rename(temp, target);
  try { await chmod(target, 0o600); } catch { /* best effort */ }
}

const localLocks = new Map();

async function acquireFileLock(root, timeoutMs = 8_000) {
  const dir = pairingDirectory(root);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = pairingLockPath(root);
  const started = Date.now();
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(`${process.pid}\n`);
      return async () => {
        await handle.close().catch(() => undefined);
        await rm(lockPath, { force: true }).catch(() => undefined);
      };
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      try {
        const info = await readFile(lockPath, "utf8");
        const pid = Number(info.trim());
        const alive = Number.isInteger(pid) && pid > 0 ? (() => { try { process.kill(pid, 0); return true; } catch (killError) { return killError?.code === "EPERM"; } })() : false;
        if (!alive) {
          await rm(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock disappeared between checks.
      }
      if (Date.now() - started > timeoutMs) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        throw new PairingError(503, "PAIRING_STATE_BUSY", "Pairing state is busy; retry shortly");
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }
}

async function withStateLock(root, callback) {
  const previous = localLocks.get(root) ?? Promise.resolve();
  let releaseLocal;
  const gate = new Promise((resolve) => { releaseLocal = resolve; });
  localLocks.set(root, previous.then(() => gate));
  await previous;
  let releaseFile;
  try {
    releaseFile = await acquireFileLock(root);
    const state = await loadPairingState(root);
    const result = await callback(state);
    await writePairingState(root, state);
    return result;
  } finally {
    if (releaseFile) await releaseFile();
    releaseLocal();
    if (localLocks.get(root) === gate) localLocks.delete(root);
  }
}

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64url");
}

function sha256Base64url(value) {
  return createHash("sha256").update(value).digest("base64url");
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function scrubEnrollmentToken(message, token) {
  let text = String(message ?? "");
  if (token) text = text.split(token).join("[redacted]");
  return text.replace(/spe_[A-Za-z0-9._~-]+/g, "[redacted]");
}

function normalizeEnrollmentToken(token) {
  if (typeof token !== "string") {
    throw new PairingError(400, "PAIRING_ENROLLMENT_TOKEN_INVALID", "An enrollment token starting with spe_ is required");
  }
  const trimmed = token.trim();
  if (
    !trimmed.startsWith(ENROLLMENT_TOKEN_PREFIX)
    || trimmed.length < 16
    || trimmed.length > 256
    || !/^spe_[A-Za-z0-9._~-]+$/.test(trimmed)
  ) {
    throw new PairingError(400, "PAIRING_ENROLLMENT_TOKEN_INVALID", "Enrollment token format is invalid (expected spe_...)");
  }
  return trimmed;
}

function pruneEnrollments(state, nowDate) {
  const nowMs = nowDate.getTime();
  const activePairingIds = new Set(
    (state.pairings ?? [])
      .filter((entry) => entry && entry.status === "active" && typeof entry.pairingId === "string")
      .map((entry) => entry.pairingId),
  );
  let entries = (state.pendingEnrollments ?? []).filter((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.enrollmentId !== "string") return false;
    if (entry.consumedAt) {
      if (entry.pairingId && activePairingIds.has(entry.pairingId)) return true;
      const consumedMs = Date.parse(entry.consumedAt);
      return Number.isFinite(consumedMs) && consumedMs + CONSUMED_ENROLLMENT_RETENTION_MS > nowMs;
    }
    const expiresMs = Date.parse(entry.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs + EXPIRED_ENROLLMENT_RETENTION_MS > nowMs;
  });
  if (entries.length > MAX_PENDING_ENROLLMENTS) {
    const rank = (entry) => {
      if (!entry.consumedAt) return Date.parse(entry.expiresAt) > nowMs ? 3 : 0;
      return entry.pairingId && activePairingIds.has(entry.pairingId) ? 2 : 1;
    };
    entries = entries
      .slice()
      .sort((a, b) => rank(a) - rank(b) || Date.parse(a.claimedAt ?? a.expiresAt ?? 0) - Date.parse(b.claimedAt ?? b.expiresAt ?? 0))
      .slice(-MAX_PENDING_ENROLLMENTS);
  }
  state.pendingEnrollments = entries;
  const deduped = [];
  const seen = new Set();
  for (let index = (state.consumedEnrollmentTokens ?? []).length - 1; index >= 0; index -= 1) {
    const hash = state.consumedEnrollmentTokens[index];
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/i.test(hash) || seen.has(hash)) continue;
    seen.add(hash);
    deduped.push(hash);
    if (deduped.length >= MAX_CONSUMED_ENROLLMENT_TOKENS) break;
  }
  state.consumedEnrollmentTokens = deduped.reverse();
}

function safeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function normalizeTime(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) throw new PairingError(500, "PAIRING_CLOCK_INVALID", "Invalid pairing clock");
  return date;
}

const pairingFailures = new Map();

function assertPairingAttemptAllowed(root, clientKey, nowDate) {
  const key = `${root}:${String(clientKey ?? "unknown")}`;
  const cutoff = nowDate.getTime() - 5 * 60_000;
  const entries = (pairingFailures.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
  if (entries.length >= 20) {
    pairingFailures.set(key, entries);
    throw new PairingError(429, "PAIRING_RATE_LIMITED", "Too many invalid pairing attempts; retry later");
  }
  pairingFailures.set(key, entries);
}

function recordPairingFailure(root, clientKey, nowDate) {
  const key = `${root}:${String(clientKey ?? "unknown")}`;
  const cutoff = nowDate.getTime() - 5 * 60_000;
  const entries = (pairingFailures.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
  entries.push(nowDate.getTime());
  pairingFailures.set(key, entries);
}

function epochSeconds(date) {
  return Math.floor(date.getTime() / 1000);
}

function normalizePublicJwk(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PairingError(400, "PAIRING_KEY_INVALID", "EC P-256 public JWK is required");
  }
  const { kty, crv, x, y } = raw;
  if (kty !== "EC" || crv !== "P-256" || typeof x !== "string" || typeof y !== "string") {
    throw new PairingError(400, "PAIRING_KEY_INVALID", "JWK must be an EC P-256 public key");
  }
  if ("d" in raw || "p" in raw || "q" in raw || "dp" in raw || "dq" in raw || "qi" in raw) {
    throw new PairingError(400, "PAIRING_KEY_INVALID", "Private key material is not accepted");
  }
  if (!/^[A-Za-z0-9_-]{43}$/.test(x) || !/^[A-Za-z0-9_-]{43}$/.test(y)) {
    throw new PairingError(400, "PAIRING_KEY_INVALID", "EC P-256 coordinates are invalid");
  }
  return { kty: "EC", crv: "P-256", x, y, alg: "ES256", use: "sig" };
}

async function publicJwkThumbprint(jwk) {
  const normalized = normalizePublicJwk(jwk);
  return calculateJwkThumbprint({ kty: normalized.kty, crv: normalized.crv, x: normalized.x, y: normalized.y }, "sha256");
}

function publicJwkFromKeyObject(keyObject) {
  return normalizePublicJwk(keyObject.export({ format: "jwk" }));
}

function generateEs256Identity() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicJwkFromKeyObject(publicKey);
  const privateJwk = privateKey.export({ format: "jwk" });
  const kid = randomUUID();
  return { kid, publicJwk, privateJwk };
}

function keyObjectFromPrivateJwk(jwk) {
  return createPublicKey({ key: jwk, format: "jwk" });
}

function privateKeyObject(jwk) {
  return importJwkForNode(jwk, true);
}

function importJwkForNode(jwk) {
  // Node's createPrivateKey is used for signing identity/receipt JWTs.
  // Lazy import avoids loading it in browsers (this module is server-only).
  return jwk;
}

async function signCompactJwt(payload, { alg = "ES256", typ = "JWT", kid, jwk, privateJwk }) {
  const header = { alg, typ, ...(kid ? { kid } : {}), ...(jwk ? { jwk } : {}) };
  const encodedHeader = base64url(JSON.stringify(header));
  const encodedPayload = base64url(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const { createPrivateKey } = await import("node:crypto");
  const key = createPrivateKey({ key: privateJwk, format: "jwk" });
  const signature = signBytes("SHA256", Buffer.from(signingInput, "utf8"), { key, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${base64url(signature)}`;
}

export async function verifyJwtWithPublicJwk(token, publicJwk, options = {}) {
  const normalized = normalizePublicJwk(publicJwk);
  const key = await importJWK(normalized, "ES256");
  return jwtVerify(token, key, {
    algorithms: ["ES256"],
    issuer: options.issuer,
    audience: options.audience,
    clockTolerance: options.clockTolerance ?? 5,
    ...(options.now ? { currentDate: new Date(options.now) } : {}),
  });
}

function decodeProofHeader(proof) {
  if (typeof proof !== "string" || proof.length > 16_000) throw new PairingError(401, "PAIRING_DPOP_INVALID", "A DPoP proof is required");
  let header;
  try {
    header = decodeProtectedHeader(proof);
  } catch {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof header is invalid");
  }
  if (String(header.typ ?? "").toLowerCase() !== "dpop+jwt") {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof type must be dpop+jwt");
  }
  if (header.alg !== "ES256") throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof algorithm must be ES256");
  let jwk;
  try {
    jwk = normalizePublicJwk(header.jwk);
  } catch {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof JWK is invalid");
  }
  return { header, jwk };
}

/**
 * Verify a DPoP proof (RFC 9449) for one exact request and consume its jti.
 * `consumeReplay` receives a scope and expiry and must return false for a
 * previously seen jti.
 */
export async function verifyDpopProof(options) {
  const {
    proof,
    method,
    htu,
    accessToken = null,
    expectedJkt = null,
    now,
    consumeReplay,
    scope = "pairing",
  } = options;
  const { header, jwk } = decodeProofHeader(proof);
  const jkt = await publicJwkThumbprint(jwk);
  if (expectedJkt && jkt !== expectedJkt) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof key does not match the token binding");
  }
  let verified;
  try {
    const key = await importJWK(jwk, "ES256");
    verified = await compactVerify(proof, key, { algorithms: ["ES256"] });
  } catch {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof signature is invalid");
  }
  if (verified.protectedHeader.alg !== "ES256") throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof algorithm is invalid");
  let claims;
  try {
    claims = JSON.parse(Buffer.from(verified.payload).toString("utf8"));
  } catch {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof payload is invalid");
  }
  const nowDate = normalizeTime(now);
  const nowSeconds = epochSeconds(nowDate);
  if (typeof claims.jti !== "string" || !claims.jti || claims.jti.length > 200) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof jti is required");
  }
  if (String(claims.htm ?? "").toUpperCase() !== String(method ?? "").toUpperCase()) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof method mismatch");
  }
  if (typeof claims.htu !== "string" || claims.htu !== htu) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof URI mismatch");
  }
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof iat is required");
  }
  if (claims.iat > nowSeconds + DPOP_CLOCK_SKEW_SECONDS) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof was issued in the future");
  }
  if (claims.iat < nowSeconds - DPOP_MAX_AGE_SECONDS) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof has expired");
  }
  if (accessToken) {
    const expectedAth = sha256Base64url(accessToken);
    if (typeof claims.ath !== "string" || !safeEqualHex(claims.ath, expectedAth)) {
      throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof ath does not match the access token");
    }
  } else if (claims.ath !== undefined) {
    throw new PairingError(401, "PAIRING_DPOP_INVALID", "DPoP proof ath is not valid without an access token");
  }
  const expiresAt = new Date((Math.max(claims.iat, nowSeconds - DPOP_CLOCK_SKEW_SECONDS) + DPOP_MAX_AGE_SECONDS + 30) * 1000).toISOString();
  const fresh = await consumeReplay(`${scope}:${jkt}:${claims.jti}`, expiresAt);
  if (!fresh) throw new PairingError(401, "PAIRING_REPLAY", "DPoP proof has already been used");
  return { jkt, jwk, claims, header };
}

function pruneReplay(state, nowDate) {
  const nowMs = nowDate.getTime();
  state.replay = (state.replay ?? []).filter((entry) => entry && typeof entry.expiresAt === "string" && Date.parse(entry.expiresAt) > nowMs);
}

function consumeLocalReplay(state, key, expiresAt, nowDate) {
  pruneReplay(state, nowDate);
  const digest = sha256Hex(key);
  if (state.replay.some((entry) => entry.keyHash === digest)) return false;
  state.replay.push({ keyHash: digest, expiresAt });
  return true;
}

function validateIssuerUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new PairingError(400, "PAIRING_ISSUER_INVALID", "Pairing issuer must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PairingError(400, "PAIRING_ISSUER_INVALID", "Pairing issuer must use https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PairingError(400, "PAIRING_ISSUER_INVALID", "Pairing issuer must be a plain origin URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    throw new PairingError(400, "PAIRING_ISSUER_INVALID", "Pairing issuer must use HTTPS except on loopback");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
}

export function normalizeServerUrl(value) {
  let url;
  try {
    url = new URL(String(value ?? "").trim());
  } catch {
    throw new PairingError(400, "PAIRING_SERVER_URL_INVALID", "Server URL must be a valid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PairingError(400, "PAIRING_SERVER_URL_INVALID", "Server URL must use http or https");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PairingError(400, "PAIRING_SERVER_URL_INVALID", "Server URL must not include credentials, query or fragment");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  if (url.protocol === "http:" && !loopback) {
    throw new PairingError(400, "PAIRING_SERVER_URL_INVALID", "Server URL must use HTTPS except on loopback");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function resolveTrustedProxy(headers = {}, env = process.env) {
  if (env.EVALS_TRUST_PROXY !== "1" && env.EVALS_TRUST_PROXY !== "true") return null;
  const forwardedProto = String(headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  const forwardedHost = String(headers["x-forwarded-host"] ?? "").split(",")[0].trim();
  if (!forwardedProto || !forwardedHost) return null;
  if (forwardedProto !== "http" && forwardedProto !== "https") return null;
  if (/[\s/\\]/.test(forwardedHost)) return null;
  return { proto: forwardedProto, host: forwardedHost };
}

export function canonicalServerUrlForRequest(rootOrState, requestUrl, headers = {}, env = process.env) {
  const state = rootOrState && typeof rootOrState === "object" ? rootOrState : null;
  const configured = state?.publicUrl || env.EVALS_PUBLIC_URL?.trim();
  if (configured) return normalizeServerUrl(configured);
  const parsed = new URL(requestUrl, "http://127.0.0.1");
  const forwarded = resolveTrustedProxy(headers, env);
  const proto = forwarded?.proto ?? (parsed.protocol === "https:" ? "https" : "http");
  const host = forwarded?.host ?? String(headers.host ?? parsed.host ?? "127.0.0.1");
  return normalizeServerUrl(`${proto}://${host}`);
}

/**
 * Build the exact DPoP htu for a request through an optional reverse-proxy path
 * prefix. Query strings and fragments are stripped per RFC 9449.
 */
export function expectedHtuForRequest(rootOrState, requestUrl, headers = {}, env = process.env) {
  const state = rootOrState && typeof rootOrState === "object" ? rootOrState : null;
  const publicUrl = state?.publicUrl || env.EVALS_PUBLIC_URL?.trim();
  const parsed = new URL(requestUrl, "http://127.0.0.1");
  let baseOrigin;
  let basePath = "";
  if (publicUrl) {
    const normalized = normalizeServerUrl(publicUrl);
    const url = new URL(normalized);
    baseOrigin = url.origin;
    basePath = url.pathname.replace(/\/+$/, "");
  } else {
    const forwarded = resolveTrustedProxy(headers, env);
    const proto = forwarded?.proto ?? (parsed.protocol === "https:" ? "https" : "http");
    const host = forwarded?.host ?? String(headers.host ?? parsed.host ?? "127.0.0.1");
    baseOrigin = `${proto}://${host}`;
  }
  let pathname = parsed.pathname;
  if (basePath && pathname.startsWith(`${basePath}/`)) pathname = pathname.slice(basePath.length);
  else if (basePath && pathname === basePath) pathname = "/";
  return `${baseOrigin}${basePath}${pathname}`;
}

async function ensureIdentity(state, nowDate) {
  if (!state.identity) {
    const generated = generateEs256Identity();
    state.identity = {
      kid: generated.kid,
      publicJwk: generated.publicJwk,
      privateJwk: generated.privateJwk,
      createdAt: nowDate.toISOString(),
    };
    if (!state.serverId) state.serverId = `esrv_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  }
  if (!state.serverId) state.serverId = `esrv_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  return state.identity;
}

function publicIdentity(state) {
  if (!state.identity || !state.serverId) return null;
  return {
    serverId: state.serverId,
    serverName: state.serverName,
    publicJwk: state.identity.publicJwk,
    keyThumbprint: state.identity.keyThumbprint ?? null,
    createdAt: state.identity.createdAt,
    rotationProofs: Array.isArray(state.rotationProofs) ? state.rotationProofs : [],
  };
}

async function withIdentityThumbprints(state) {
  if (!state.identity) return state;
  state.identity.keyThumbprint = await publicJwkThumbprint(state.identity.publicJwk);
  return state;
}

export async function createPairingCode(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  const ttlSeconds = Math.max(30, Math.min(MAX_PAIRING_CODE_TTL_SECONDS, Math.floor(Number(options.ttlSeconds) || DEFAULT_PAIRING_CODE_TTL_SECONDS)));
  const issuer = validateIssuerUrl(options.issuer);
  const workspaceId = String(options.workspaceId ?? "").trim();
  if (!workspaceId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(workspaceId)) {
    throw new PairingError(400, "PAIRING_WORKSPACE_INVALID", "An exact Spectra workspace id is required");
  }
  const permissions = normalizePairingPermissions(options.permissions);
  const serverUrl = options.serverUrl ? normalizeServerUrl(options.serverUrl) : (process.env.EVALS_PUBLIC_URL?.trim() ? normalizeServerUrl(process.env.EVALS_PUBLIC_URL) : null);
  const serverName = typeof options.serverName === "string" && options.serverName.trim()
    ? options.serverName.trim().slice(0, 120)
    : undefined;
  const code = `spc_${randomBytes(24).toString("base64url")}`;
  const codeHash = sha256Hex(code);
  const codeId = `paircode_${randomUUID()}`;
  const expiresAt = new Date(nowDate.getTime() + ttlSeconds * 1000).toISOString();
  const result = await withStateLock(root, async (state) => {
    const identity = await ensureIdentity(state, nowDate);
    state.enabled = true;
    state.publicUrl = serverUrl ?? state.publicUrl ?? null;
    if (serverName) state.serverName = serverName;
    state.identity.keyThumbprint = await publicJwkThumbprint(identity.publicJwk);
    const nowMs = nowDate.getTime();
    state.pendingCodes = state.pendingCodes.filter((entry) => !entry.usedAt && !entry.revokedAt && Date.parse(entry.expiresAt) > nowMs);
    state.pendingCodes.push({
      id: codeId,
      codeHash,
      issuer,
      workspaceId,
      permissions,
      serverUrl: serverUrl ?? null,
      createdAt: nowDate.toISOString(),
      expiresAt,
      usedAt: null,
      revokedAt: null,
    });
    return {
      code,
      codeId,
      protocolVersion: PAIRING_PROTOCOL_VERSION,
      expiresAt,
      issuer,
      workspaceId,
      permissions,
      serverId: state.serverId,
      serverName: state.serverName,
      serverUrl: serverUrl ?? null,
      keyThumbprint: state.identity.keyThumbprint,
      publicJwk: identity.publicJwk,
    };
  });
  return result;
}

function findPendingCodeByHash(state, codeHash) {
  return state.pendingCodes.find((entry) => safeEqualHex(entry.codeHash, codeHash));
}

function validatePairingCodeHash(state, code, nowDate) {
  if (typeof code !== "string" || code.length < 16 || code.length > 256) {
    throw new PairingError(401, "PAIRING_CODE_INVALID", "Pairing code is invalid or expired");
  }
  const codeHash = sha256Hex(code.trim());
  const entry = findPendingCodeByHash(state, codeHash);
  if (!entry) throw new PairingError(401, "PAIRING_CODE_INVALID", "Pairing code is invalid or expired");
  if (entry.usedAt) throw new PairingError(409, "PAIRING_CODE_USED", "Pairing code has already been used");
  if (entry.revokedAt) throw new PairingError(401, "PAIRING_CODE_REVOKED", "Pairing code has been revoked");
  if (Date.parse(entry.expiresAt) <= nowDate.getTime()) throw new PairingError(401, "PAIRING_CODE_EXPIRED", "Pairing code has expired");
  return entry;
}

export async function pairingStatus(root) {
  const state = await withIdentityThumbprints(await loadPairingState(root));
  const identity = state.identity ? publicIdentity(state) : null;
  return {
    schemaVersion: PAIRING_PROTOCOL_VERSION,
    enabled: Boolean(state.enabled),
    serverId: state.serverId,
    serverName: state.serverName,
    publicUrl: state.publicUrl,
    identity: identity
      ? { ...identity, rotationProofs: undefined }
      : null,
    keyThumbprint: state.identity?.keyThumbprint ?? null,
    rotationProofs: state.rotationProofs.map((entry) => ({ fromThumbprint: entry.fromThumbprint, toThumbprint: entry.toThumbprint, createdAt: entry.createdAt })),
    pendingCodes: state.pendingCodes.map((entry) => ({
      id: entry.id,
      issuer: entry.issuer,
      workspaceId: entry.workspaceId,
      permissions: entry.permissions,
      serverUrl: entry.serverUrl,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      usedAt: entry.usedAt,
      revokedAt: entry.revokedAt ?? null,
    })),
    pendingEnrollments: state.pendingEnrollments.map((entry) => ({
      enrollmentId: entry.enrollmentId,
      issuer: entry.issuer,
      workspaceId: entry.workspaceId,
      serverUrl: entry.serverUrl,
      approvedPermissions: entry.approvedPermissions,
      expiresAt: entry.expiresAt,
      claimedAt: entry.claimedAt ?? null,
      consumedAt: entry.consumedAt ?? null,
      pairingId: entry.pairingId ?? null,
    })),
    pairings: state.pairings.map((entry) => ({
      pairingId: entry.pairingId,
      serverId: entry.serverId,
      issuer: entry.issuer,
      workspaceId: entry.workspaceId,
      accountId: entry.accountId,
      oryIssuer: entry.oryIssuer,
      orySubject: entry.orySubject,
      email: entry.email,
      displayName: entry.displayName,
      permissions: entry.permissions,
      jkt: entry.jkt,
      status: entry.status,
      createdAt: entry.createdAt,
      activatedAt: entry.activatedAt,
      revokedAt: entry.revokedAt ?? null,
      revokedReason: entry.revokedReason ?? null,
      lastUsedAt: entry.lastUsedAt ?? null,
      ...(entry.enrollmentId ? { enrollmentId: entry.enrollmentId } : {}),
    })),
  };
}

export async function identifyPairingServer(root, options = {}) {
  const state = await withIdentityThumbprints(await loadPairingState(root));
  const serverUrl = state.publicUrl ?? (options.requestUrl ? canonicalServerUrlForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env) : null);
  const capabilities = {
    enrollmentSupported: true,
    enrollmentProtocolVersion: PAIRING_PROTOCOL_VERSION,
    modes: ["enrollment", "code"],
    interactiveApprovalSupported: false,
    permissions: [...PAIRING_PERMISSIONS],
  };
  if (!state.identity || !state.serverId) {
    return {
      protocolVersion: PAIRING_PROTOCOL_VERSION,
      enabled: false,
      pairingEnabled: false,
      serverId: null,
      serverName: state.serverName,
      serverUrl,
      publicUrl: serverUrl,
      publicJwk: null,
      keyThumbprint: null,
      rotationProofs: [],
      ...capabilities,
    };
  }
  return {
    protocolVersion: PAIRING_PROTOCOL_VERSION,
    enabled: Boolean(state.enabled),
    pairingEnabled: Boolean(state.enabled),
    serverId: state.serverId,
    serverName: state.serverName,
    serverUrl,
    publicUrl: serverUrl,
    publicJwk: state.identity.publicJwk,
    keyThumbprint: state.identity.keyThumbprint,
    rotationProofs: state.rotationProofs.map((entry) => ({ proof: entry.proof, fromThumbprint: entry.fromThumbprint, toThumbprint: entry.toThumbprint, createdAt: entry.createdAt })),
    ...capabilities,
  };
}

export async function createPairingContext(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  const state = await withIdentityThumbprints(await loadPairingState(root));
  assertPairingAttemptAllowed(root, options.clientKey, nowDate);
  if (!state.enabled) throw new PairingError(404, "PAIRING_DISABLED", "Server pairing is not enabled on this evaluation server");
  const code = options.code;
  // Wrong codes never reveal whether pairing is enabled or what workspace is expected.
  let entry;
  try {
    entry = validatePairingCodeHash(state, code, nowDate);
  } catch (error) {
    recordPairingFailure(root, options.clientKey, nowDate);
    throw error;
  }
  const identity = publicIdentity(state);
  const serverUrl = entry.serverUrl ?? canonicalServerUrlForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env);
  return {
    protocolVersion: PAIRING_PROTOCOL_VERSION,
    serverId: state.serverId,
    serverName: state.serverName,
    serverUrl,
    publicJwk: identity.publicJwk,
    keyThumbprint: identity.keyThumbprint,
    expectedIssuer: entry.issuer,
    expectedWorkspaceId: entry.workspaceId,
    permissions: entry.permissions,
    expiresAt: entry.expiresAt,
    apiVersion: options.apiVersion ?? "1.0",
    serverVersion: options.serverVersion ?? null,
  };
}

const issuerCache = new Map();

function validateSameOriginEndpointUrl(rawValue, issuerUrl, code, label) {
  let endpointUrl;
  try { endpointUrl = new URL(rawValue); } catch { throw new PairingError(503, code, `${label} URL is invalid`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(endpointUrl.hostname);
  if (endpointUrl.origin !== issuerUrl.origin || (endpointUrl.protocol !== "https:" && !(endpointUrl.protocol === "http:" && loopback))) {
    throw new PairingError(503, code, `${label} URL must share the approved issuer origin and use HTTPS except on loopback`);
  }
  if (endpointUrl.username || endpointUrl.password || endpointUrl.search || endpointUrl.hash) {
    throw new PairingError(503, code, `${label} URL is unsafe`);
  }
  return endpointUrl.toString();
}

function validateSafeHttpUrl(rawValue, code, label) {
  let parsed;
  try { parsed = new URL(String(rawValue ?? "")); } catch { throw new PairingError(502, code, `${label} is invalid`); }
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname);
  if ((parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) || parsed.username || parsed.password) {
    throw new PairingError(502, code, `${label} must use HTTPS except on loopback`);
  }
  return parsed.toString();
}

async function discoverIssuer(issuer, fetchImpl) {
  const normalized = validateIssuerUrl(issuer);
  const cached = issuerCache.get(normalized);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  let discoveryResponse;
  try {
    discoveryResponse = await fetchImpl(`${normalized}${PAIRING_DISCOVERY_PATH}`, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer discovery is unavailable");
  }
  if (!discoveryResponse.ok) throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer discovery failed");
  let payload;
  try { payload = await discoveryResponse.json(); } catch { throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer discovery is invalid"); }
  if (!payload || typeof payload !== "object" || typeof payload.issuer !== "string" || typeof payload.jwks_uri !== "string") {
    throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer discovery response is invalid");
  }
  if (payload.product !== undefined && payload.product !== "spectra") {
    throw new PairingError(401, "PAIRING_PRODUCT_MISMATCH", "Pairing issuer discovery does not belong to Spectra");
  }
  if (validateIssuerUrl(payload.issuer) !== normalized) {
    throw new PairingError(401, "PAIRING_ISSUER_MISMATCH", "Pairing issuer discovery does not match the approved issuer");
  }
  const issuerUrl = new URL(normalized);
  const jwksUrl = validateSameOriginEndpointUrl(payload.jwks_uri, issuerUrl, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer JWKS");
  const enrollmentInspectUrl = typeof payload.enrollment_inspect_url === "string"
    ? validateSameOriginEndpointUrl(payload.enrollment_inspect_url, issuerUrl, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer enrollment inspect")
    : null;
  const enrollmentClaimUrl = typeof payload.enrollment_claim_url === "string"
    ? validateSameOriginEndpointUrl(payload.enrollment_claim_url, issuerUrl, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer enrollment claim")
    : null;
  const enrollmentProtocolVersion = typeof payload.enrollment_protocol_version === "string"
    ? payload.enrollment_protocol_version.trim()
    : null;
  const enrollmentTokenTtlSeconds = payload.enrollment_token_ttl_seconds === undefined
    ? null
    : Number(payload.enrollment_token_ttl_seconds);
  const value = {
    issuer: normalized,
    jwksUrl,
    enrollmentProtocolVersion,
    enrollmentInspectUrl,
    enrollmentClaimUrl,
    enrollmentTokenTtlSeconds,
    keys: null,
    keysExpiresAt: 0,
  };
  issuerCache.set(normalized, { value, expiresAt: Date.now() + 60_000 });
  return value;
}

function assertEnrollmentDiscovery(discovery) {
  if (discovery.enrollmentProtocolVersion !== PAIRING_PROTOCOL_VERSION) {
    throw new PairingError(503, "PAIRING_ENROLLMENT_UNSUPPORTED", `Pairing issuer does not support enrollment protocol ${PAIRING_PROTOCOL_VERSION}`);
  }
  if (!discovery.enrollmentInspectUrl || !discovery.enrollmentClaimUrl) {
    throw new PairingError(503, "PAIRING_ENROLLMENT_UNSUPPORTED", "Pairing issuer discovery does not advertise enrollment endpoints");
  }
  if (
    discovery.enrollmentTokenTtlSeconds !== null
    && (!Number.isFinite(discovery.enrollmentTokenTtlSeconds) || discovery.enrollmentTokenTtlSeconds <= 0 || discovery.enrollmentTokenTtlSeconds > MAX_ENROLLMENT_TOKEN_TTL_SECONDS)
  ) {
    throw new PairingError(503, "PAIRING_ENROLLMENT_UNSUPPORTED", "Pairing issuer enrollment token TTL is invalid");
  }
}

async function postEnrollmentJson(url, body, token, fetchImpl, failureCode, fallbackMessage) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", fallbackMessage);
  }
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const rawCode = payload && typeof payload === "object" && payload.error && typeof payload.error === "object"
      ? payload.error.code
      : payload && typeof payload === "object" ? payload.code : undefined;
    const rawMessage = payload && typeof payload === "object" && payload.error && typeof payload.error === "object"
      ? payload.error.message
      : payload && typeof payload === "object" && typeof payload.error === "string"
        ? payload.error
        : payload && typeof payload === "object" ? payload.message : undefined;
    const safeMessage = rawMessage ? scrubEnrollmentToken(rawMessage, token) : fallbackMessage;
    const safeCode = typeof rawCode === "string" && /^[A-Z0-9_]{2,64}$/.test(rawCode) ? rawCode : failureCode;
    const status = response.status >= 400 && response.status < 500 ? response.status : 503;
    throw new PairingError(status, safeCode, safeMessage);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new PairingError(502, failureCode, fallbackMessage);
  }
  return payload;
}

function validateInspectedEnrollment(payload, discovery, nowDate) {
  if (payload.product !== undefined && payload.product !== "spectra") {
    throw new PairingError(401, "PAIRING_PRODUCT_MISMATCH", "Enrollment target product is not spectra");
  }
  if (payload.product !== "spectra") {
    throw new PairingError(401, "PAIRING_PRODUCT_MISMATCH", "Enrollment response must identify product spectra");
  }
  const enrollmentId = typeof payload.enrollmentId === "string" ? payload.enrollmentId.trim() : "";
  if (!enrollmentId || enrollmentId.length > 128) {
    throw new PairingError(502, "PAIRING_ENROLLMENT_INVALID", "Enrollment inspection response is missing enrollmentId");
  }
  if (typeof payload.issuer !== "string" || validateIssuerUrl(payload.issuer) !== discovery.issuer) {
    throw new PairingError(401, "PAIRING_ISSUER_MISMATCH", "Enrollment issuer does not match the approved issuer");
  }
  const workspaceId = typeof payload.workspaceId === "string" ? payload.workspaceId.trim() : "";
  if (!workspaceId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(workspaceId)) {
    throw new PairingError(502, "PAIRING_ENROLLMENT_INVALID", "Enrollment inspection response is missing a valid workspaceId");
  }
  const workspaceName = typeof payload.workspaceName === "string" && payload.workspaceName.trim()
    ? payload.workspaceName.trim()
    : workspaceId;
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  const expectedServerUrl = payload.expectedServerUrl === null || payload.expectedServerUrl === undefined
    ? null
    : normalizeServerUrl(payload.expectedServerUrl);
  const requestedPermissions = normalizePairingPermissions(payload.requestedPermissions);
  const expiresAt = typeof payload.expiresAt === "string" ? payload.expiresAt.trim() : "";
  const expiresMs = Date.parse(expiresAt);
  if (!expiresAt || Number.isNaN(expiresMs)) {
    throw new PairingError(502, "PAIRING_ENROLLMENT_INVALID", "Enrollment inspection response has an invalid expiresAt");
  }
  if (expiresMs <= nowDate.getTime()) {
    throw new PairingError(401, "PAIRING_ENROLLMENT_EXPIRED", "Enrollment token has expired");
  }
  const approvalUrl = validateSafeHttpUrl(payload.approvalUrl, "PAIRING_ENROLLMENT_INVALID", "Enrollment approvalUrl");
  return {
    enrollmentId,
    product: "spectra",
    issuer: discovery.issuer,
    workspaceId,
    workspaceName,
    name,
    expectedServerUrl,
    requestedPermissions,
    expiresAt: new Date(expiresMs).toISOString(),
    approvalUrl,
  };
}

function assertExpectedServerUrlMatches(expectedServerUrl, serverUrl) {
  if (!expectedServerUrl) return;
  const expected = new URL(expectedServerUrl);
  const actual = new URL(serverUrl);
  const expectedPath = expected.pathname.replace(/\/+$/, "");
  const matches = expectedPath ? normalizeServerUrl(expectedServerUrl) === serverUrl : expected.origin === actual.origin;
  if (!matches) {
    throw new PairingError(400, "PAIRING_SERVER_MISMATCH", `Server URL ${serverUrl} does not match the enrollment's expected server URL ${expectedServerUrl}`);
  }
}

export async function inspectSpectraEnrollment({ issuer, token, fetchImpl = globalThis.fetch, now } = {}) {
  if (!fetchImpl) throw new PairingError(503, "PAIRING_UNAVAILABLE", "No fetch implementation is available");
  const nowDate = normalizeTime(now);
  const normalizedToken = normalizeEnrollmentToken(token);
  const discovery = await discoverIssuer(issuer, fetchImpl);
  assertEnrollmentDiscovery(discovery);
  const payload = await postEnrollmentJson(
    discovery.enrollmentInspectUrl,
    { token: normalizedToken },
    normalizedToken,
    fetchImpl,
    "PAIRING_ENROLLMENT_INSPECT_FAILED",
    "Enrollment inspection failed",
  );
  return validateInspectedEnrollment(payload, discovery, nowDate);
}

export async function enrollWithSpectra(root, input = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? input.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new PairingError(503, "PAIRING_UNAVAILABLE", "No fetch implementation is available");
  const nowDate = normalizeTime(deps.now ?? input.now);
  const env = deps.env ?? input.env ?? process.env;
  const serverVersion = typeof (deps.serverVersion ?? input.serverVersion) === "string" && (deps.serverVersion ?? input.serverVersion).trim()
    ? String(deps.serverVersion ?? input.serverVersion).trim()
    : DEFAULT_SERVER_VERSION;
  const normalizedToken = normalizeEnrollmentToken(input.token);
  const tokenHash = sha256Hex(normalizedToken);
  const issuer = validateIssuerUrl(input.issuer);
  const requestedServerName = typeof input.serverName === "string" && input.serverName.trim()
    ? input.serverName.trim().slice(0, 120)
    : undefined;

  const currentState = await loadPairingState(root);
  const rawServerUrl = input.serverUrl ?? currentState.publicUrl ?? env.EVALS_PUBLIC_URL?.trim();
  if (!rawServerUrl || !String(rawServerUrl).trim()) {
    throw new PairingError(400, "SERVER_URL_REQUIRED", "A reachable server URL is required (pass --server-url or set EVALS_PUBLIC_URL)");
  }
  const serverUrl = normalizeServerUrl(rawServerUrl);

  const discovery = await discoverIssuer(issuer, fetchImpl);
  assertEnrollmentDiscovery(discovery);
  const inspectPayload = await postEnrollmentJson(
    discovery.enrollmentInspectUrl,
    { token: normalizedToken },
    normalizedToken,
    fetchImpl,
    "PAIRING_ENROLLMENT_INSPECT_FAILED",
    "Enrollment inspection failed",
  );
  const inspected = validateInspectedEnrollment(inspectPayload, discovery, nowDate);
  assertExpectedServerUrlMatches(inspected.expectedServerUrl, serverUrl);

  const approvedPermissions = normalizePairingPermissions(input.permissions ?? inspected.requestedPermissions);
  const loadedKeys = await loadIssuerJwks(discovery, fetchImpl, true);
  const pinnedKeys = loadedKeys
    .filter((key) => key && typeof key === "object" && key.kty === "EC" && key.crv === "P-256")
    .map((key) => {
      const normalized = normalizePublicJwk(key);
      return { ...normalized, ...(typeof key.kid === "string" && key.kid ? { kid: key.kid } : {}) };
    });
  if (pinnedKeys.length === 0) {
    throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer published no ES256 signing keys");
  }
  const pinnedJwks = { keys: pinnedKeys };

  const signingIdentity = await withStateLock(root, async (state) => {
    const identity = await ensureIdentity(state, nowDate);
    state.identity.keyThumbprint = await publicJwkThumbprint(identity.publicJwk);
    return {
      serverId: state.serverId,
      serverName: requestedServerName ?? state.serverName,
      kid: identity.kid,
      publicJwk: identity.publicJwk,
      privateJwk: identity.privateJwk,
      keyThumbprint: state.identity.keyThumbprint,
    };
  });

  const iat = epochSeconds(nowDate);
  const claimJwt = await signCompactJwt({
    type: "spectra-enrollment-claim",
    product: "spectra",
    iss: signingIdentity.serverId,
    sub: inspected.enrollmentId,
    aud: discovery.issuer,
    server_id: signingIdentity.serverId,
    server_name: signingIdentity.serverName,
    server_url: serverUrl,
    key_thumbprint: signingIdentity.keyThumbprint,
    approved_permissions: approvedPermissions,
    server_version: serverVersion,
    capabilities: {
      protocolVersion: PAIRING_PROTOCOL_VERSION,
      modes: ["enrollment", "code"],
    },
    iat,
    exp: iat + MAX_ENROLLMENT_TOKEN_TTL_SECONDS,
    jti: randomUUID(),
  }, {
    alg: "ES256",
    typ: ENROLLMENT_CLAIM_TYP,
    kid: signingIdentity.kid,
    jwk: signingIdentity.publicJwk,
    privateJwk: signingIdentity.privateJwk,
  });

  const claimResponse = await postEnrollmentJson(
    discovery.enrollmentClaimUrl,
    { token: normalizedToken, claimJwt },
    normalizedToken,
    fetchImpl,
    "PAIRING_ENROLLMENT_CLAIM_FAILED",
    "Enrollment claim failed",
  );
  if (claimResponse.enrollmentId !== inspected.enrollmentId) {
    throw new PairingError(502, "PAIRING_ENROLLMENT_INVALID", "Enrollment claim response returned a mismatched enrollmentId");
  }
  if (claimResponse.status !== "awaiting_confirmation") {
    throw new PairingError(502, "PAIRING_ENROLLMENT_INVALID", "Enrollment claim response returned an unexpected status");
  }
  const approvalUrl = validateSafeHttpUrl(claimResponse.approvalUrl ?? inspected.approvalUrl, "PAIRING_ENROLLMENT_INVALID", "Enrollment approvalUrl");
  const expiresAtRaw = typeof claimResponse.expiresAt === "string" && claimResponse.expiresAt.trim()
    ? claimResponse.expiresAt.trim()
    : inspected.expiresAt;
  const expiresMs = Date.parse(expiresAtRaw);
  if (Number.isNaN(expiresMs)) {
    throw new PairingError(502, "PAIRING_ENROLLMENT_INVALID", "Enrollment claim response has an invalid expiresAt");
  }
  const expiresAt = new Date(expiresMs).toISOString();

  await withStateLock(root, async (state) => {
    state.enabled = true;
    if (input.serverUrl || !state.publicUrl) state.publicUrl = serverUrl;
    if (requestedServerName) state.serverName = requestedServerName;
    const nowIso = nowDate.toISOString();
    const existing = state.pendingEnrollments.find((entry) => entry.enrollmentId === inspected.enrollmentId);
    if (existing) {
      existing.tokenHash = tokenHash;
      existing.issuer = discovery.issuer;
      existing.workspaceId = inspected.workspaceId;
      existing.serverUrl = serverUrl;
      existing.approvedPermissions = approvedPermissions;
      existing.jwks = pinnedJwks;
      existing.expiresAt = expiresAt;
      existing.claimedAt = existing.claimedAt ?? nowIso;
    } else {
      state.pendingEnrollments.push({
        enrollmentId: inspected.enrollmentId,
        tokenHash,
        issuer: discovery.issuer,
        workspaceId: inspected.workspaceId,
        serverUrl,
        approvedPermissions,
        jwks: pinnedJwks,
        expiresAt,
        claimedAt: nowIso,
        consumedAt: null,
        pairingId: null,
      });
    }
    if (!state.consumedEnrollmentTokens.some((hash) => safeEqualHex(hash, tokenHash))) {
      state.consumedEnrollmentTokens.push(tokenHash);
    }
    pruneEnrollments(state, nowDate);
  });

  return {
    enrollmentId: inspected.enrollmentId,
    status: "awaiting_confirmation",
    product: "spectra",
    issuer: discovery.issuer,
    workspaceId: inspected.workspaceId,
    workspaceName: inspected.workspaceName,
    name: inspected.name,
    serverId: signingIdentity.serverId,
    serverName: signingIdentity.serverName,
    serverUrl,
    keyThumbprint: signingIdentity.keyThumbprint,
    approvedPermissions,
    requestedPermissions: inspected.requestedPermissions,
    approvalUrl,
    expiresAt,
  };
}

async function loadIssuerJwks(discovery, fetchImpl, forceRefresh = false) {
  if (!forceRefresh && discovery.keys && discovery.keysExpiresAt > Date.now()) return discovery.keys;
  let response;
  try {
    response = await fetchImpl(discovery.jwksUrl, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer keys are unavailable");
  }
  if (!response.ok) throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer keys request failed");
  let payload;
  try { payload = await response.json(); } catch { throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer keys are invalid"); }
  if (!payload || !Array.isArray(payload.keys)) throw new PairingError(503, "PAIRING_ISSUER_UNAVAILABLE", "Pairing issuer keys are invalid");
  discovery.keys = payload.keys.filter((key) => key && typeof key === "object" && key.kty === "EC" && key.crv === "P-256");
  discovery.keysExpiresAt = Date.now() + 5 * 60_000;
  return discovery.keys;
}

async function verifyJwtAgainstKeys(token, keys, { issuer, now, audience, clockTolerance = 5 }) {
  let header;
  try { header = decodeProtectedHeader(token); } catch { throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token header is invalid"); }
  if (header.alg !== "ES256") throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token algorithm must be ES256");
  if (!header.kid) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token kid is required");
  const candidates = keys.filter((key) => key && typeof key === "object" && key.kty === "EC" && key.crv === "P-256" && key.kid === header.kid);
  if (candidates.length === 0) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token signing key is unknown");
  let verified;
  let lastError;
  for (const jwk of candidates) {
    try {
      const key = await importJWK({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, alg: "ES256" }, "ES256");
      verified = await jwtVerify(token, key, {
        algorithms: ["ES256"],
        issuer,
        audience,
        clockTolerance,
        currentDate: new Date(now),
      });
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!verified) {
    const message = lastError instanceof Error && /expired/i.test(lastError.message) ? "Pairing token has expired" : "Pairing token is invalid";
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", message);
  }
  return { payload: verified.payload, header };
}

async function verifyIssuerJwt(token, { issuer, fetchImpl, now, audience, clockTolerance = 5 }) {
  const discovery = await discoverIssuer(issuer, fetchImpl);
  let header;
  try { header = decodeProtectedHeader(token); } catch { throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token header is invalid"); }
  if (header.alg !== "ES256") throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token algorithm must be ES256");
  if (!header.kid) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token kid is required");
  let keys = await loadIssuerJwks(discovery, fetchImpl);
  if (!keys.some((key) => key.kid === header.kid)) keys = await loadIssuerJwks(discovery, fetchImpl, true);
  const { payload } = await verifyJwtAgainstKeys(token, keys, {
    issuer: discovery.issuer,
    now,
    audience,
    clockTolerance,
  });
  return { payload, discovery, header };
}

function validateTokenPermissions(value) {
  if (!Array.isArray(value) || value.length === 0) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token permissions are missing");
  const unique = [...new Set(value.map(String))];
  for (const permission of unique) {
    if (!PAIRING_PERMISSIONS.includes(permission)) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token contains an unknown permission");
  }
  return unique;
}

function validateSubjectClaims(payload) {
  const accountId = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const accountIdClaim = typeof payload.account_id === "string" ? payload.account_id.trim() : "";
  const oryIssuer = typeof payload.ory_issuer === "string" ? payload.ory_issuer.trim() : "";
  const orySubject = typeof payload.ory_subject === "string" ? payload.ory_subject.trim() : "";
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const displayName = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!accountId || accountId !== accountIdClaim || !oryIssuer || !orySubject || !email) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token identity claims are incomplete");
  }
  return { accountId, oryIssuer, orySubject, email, displayName: displayName || email };
}

function validateTokenTtl(payload, nowSeconds) {
  if (typeof payload.iat !== "number" || typeof payload.exp !== "number" || !Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token timestamps are invalid");
  }
  if (payload.exp <= nowSeconds) throw new PairingError(401, "PAIRING_TOKEN_EXPIRED", "Pairing token has expired");
  if (payload.exp - payload.iat > MAX_PAIRING_TOKEN_TTL_SECONDS) {
    throw new PairingError(401, "PAIRING_TOKEN_TTL_INVALID", "Pairing token lifetime exceeds five minutes");
  }
  if (payload.iat > nowSeconds + DPOP_CLOCK_SKEW_SECONDS) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token was issued in the future");
  }
  if (typeof payload.jti !== "string" || !payload.jti) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token jti is required");
}

async function signServerJwt(state, payload, { typ, nowDate }) {
  const identity = state.identity;
  return signCompactJwt({ iss: state.serverId, iat: epochSeconds(nowDate), ...payload }, {
    alg: "ES256",
    typ,
    kid: identity.keyThumbprint ?? state.serverId,
    privateJwk: identity.privateJwk,
  });
}

function extractClaimPairingToken(options) {
  const authorization = String(options.authorization ?? "").trim();
  if (authorization) {
    const match = /^DPoP\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization);
    if (!match) throw new PairingError(401, "PAIRING_TOKEN_REQUIRED", "A DPoP pairing token is required");
    return match[1];
  }
  if (typeof options.pairingToken === "string" && options.pairingToken.trim()) {
    return options.pairingToken.trim();
  }
  throw new PairingError(401, "PAIRING_TOKEN_REQUIRED", "A DPoP pairing token is required");
}

function formatPairingResponse(record) {
  return {
    pairingId: record.pairingId,
    serverId: record.serverId,
    issuer: record.issuer,
    workspaceId: record.workspaceId,
    accountId: record.accountId,
    oryIssuer: record.oryIssuer,
    orySubject: record.orySubject,
    email: record.email,
    displayName: record.displayName,
    permissions: record.permissions,
    effectivePermissions: record.effectivePermissions,
    jkt: record.jkt,
    serverUrl: record.serverUrl,
    activatedAt: record.activatedAt,
    ...(record.enrollmentId ? { enrollmentId: record.enrollmentId } : {}),
  };
}

async function claimEnrollmentPairing(root, state, options, pairingToken, nowDate) {
  const enrollmentId = typeof options.enrollmentId === "string" ? options.enrollmentId.trim() : "";
  if (!enrollmentId) {
    recordPairingFailure(root, options.clientKey, nowDate);
    throw new PairingError(400, "PAIRING_ENROLLMENT_INVALID", "enrollmentId is required");
  }
  const entry = state.pendingEnrollments.find((item) => item.enrollmentId === enrollmentId);
  if (!entry) {
    recordPairingFailure(root, options.clientKey, nowDate);
    throw new PairingError(404, "PAIRING_ENROLLMENT_NOT_FOUND", "Enrollment request was not found on this evaluation server");
  }
  if (!entry.consumedAt && Date.parse(entry.expiresAt) <= nowDate.getTime()) {
    throw new PairingError(401, "PAIRING_ENROLLMENT_EXPIRED", "Enrollment has expired");
  }
  let unverified;
  try { unverified = decodeJwt(pairingToken); } catch { throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token payload is invalid"); }
  if (unverified.iss !== entry.issuer) {
    throw new PairingError(401, "PAIRING_ISSUER_MISMATCH", "Pairing token issuer does not match the enrolled issuer");
  }
  const pinnedKeys = Array.isArray(entry.jwks) ? entry.jwks : Array.isArray(entry.jwks?.keys) ? entry.jwks.keys : [];
  const { payload } = await verifyJwtAgainstKeys(pairingToken, pinnedKeys, {
    issuer: entry.issuer,
    now: nowDate,
    audience: state.serverId,
  });
  validateTokenTtl(payload, epochSeconds(nowDate));
  if (payload.product !== undefined && payload.product !== "spectra") {
    throw new PairingError(401, "PAIRING_PRODUCT_MISMATCH", "Token product is not spectra");
  }
  if (payload.token_use !== "pairing") {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Token is not a Spectra server pairing token");
  }
  if (payload.enrollment_id !== entry.enrollmentId) {
    throw new PairingError(401, "PAIRING_ENROLLMENT_MISMATCH", "Pairing token enrollment does not match this server enrollment");
  }
  if (typeof payload.workspace_id === "string" && typeof payload.workspace === "string" && payload.workspace_id !== payload.workspace) {
    throw new PairingError(401, "PAIRING_WORKSPACE_MISMATCH", "Pairing token workspace claims conflict");
  }
  const tokenWorkspace = typeof payload.workspace_id === "string" ? payload.workspace_id : payload.workspace;
  if (tokenWorkspace !== entry.workspaceId) {
    throw new PairingError(401, "PAIRING_WORKSPACE_MISMATCH", "Pairing token workspace does not match the enrolled workspace");
  }
  if (payload.server_id !== state.serverId || payload.server_key_thumbprint !== state.identity.keyThumbprint) {
    throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing token is bound to a different evaluation server");
  }
  const expectedServerUrl = entry.serverUrl ?? canonicalServerUrlForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env);
  if (payload.server_url !== expectedServerUrl) {
    throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing token audience URL does not match this evaluation server");
  }
  const audience = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud ?? "")];
  if (!audience.includes(state.serverId) || !audience.includes(expectedServerUrl)) {
    throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing token audience is not bound to this evaluation server");
  }
  if (typeof payload.pairing !== "string" || !payload.pairing || typeof payload.nonce !== "string" || !payload.nonce) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token binding claims are missing");
  }
  const tokenPermissions = validateTokenPermissions(payload.permissions);
  if (!isPermissionSubset(tokenPermissions, entry.approvedPermissions)) {
    throw new PairingError(403, "PAIRING_PERMISSION_DENIED", "Pairing token permissions exceed the locally approved permissions");
  }
  const identity = validateSubjectClaims(payload);
  if (!payload.cnf || typeof payload.cnf !== "object" || typeof payload.cnf.jkt !== "string" || !payload.cnf.jwk) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token is not DPoP-bound");
  }
  const cnfJwk = normalizePublicJwk(payload.cnf.jwk);
  const cnfJkt = await publicJwkThumbprint(cnfJwk);
  if (cnfJkt !== payload.cnf.jkt) {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token DPoP binding is invalid");
  }
  const expectedHtu = expectedHtuForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env);
  const localPermissions = intersectPermissions(entry.approvedPermissions, tokenPermissions);
  if (localPermissions.length === 0) {
    throw new PairingError(403, "PAIRING_PERMISSION_DENIED", "Pairing token grants no permissions allowed by the local ceiling");
  }
  if (entry.consumedAt) {
    const existingPairing = state.pairings.find((item) => item.pairingId === entry.pairingId);
    if (
      entry.pairingId !== payload.pairing
      || !existingPairing
      || existingPairing.status !== "active"
      || existingPairing.accountId !== identity.accountId
      || existingPairing.workspaceId !== entry.workspaceId
      || existingPairing.jkt !== cnfJkt
    ) {
      throw new PairingError(409, "PAIRING_ENROLLMENT_CONSUMED", "Enrollment has already been consumed by another pairing");
    }
    await verifyDpopProof({
      proof: options.dpopProof,
      method: options.method ?? "POST",
      htu: expectedHtu,
      accessToken: pairingToken,
      expectedJkt: cnfJkt,
      now: nowDate,
      scope: `pairing-token:${payload.pairing}`,
      consumeReplay: async (key, expiresAt) => consumeLocalReplay(state, key, expiresAt, nowDate),
    });
    const receiptExp = epochSeconds(nowDate) + MAX_PAIRING_TOKEN_TTL_SECONDS;
    const receipt = await signServerJwt(state, {
      aud: entry.issuer,
      sub: existingPairing.pairingId,
      exp: receiptExp,
      jti: `receipt_${randomUUID()}`,
      pairing: existingPairing.pairingId,
      enrollment_id: entry.enrollmentId,
      nonce: payload.nonce,
      pairing_token_jti: payload.jti,
      server_id: state.serverId,
      server_url: existingPairing.serverUrl,
      server_key_thumbprint: state.identity.keyThumbprint,
      workspace: entry.workspaceId,
      issuer: entry.issuer,
      account_id: identity.accountId,
      ory_issuer: identity.oryIssuer,
      ory_subject: identity.orySubject,
      email: identity.email,
      name: identity.displayName,
      dpop_jkt: cnfJkt,
      permissions: existingPairing.permissions,
      effective_permissions: existingPairing.effectivePermissions ?? localPermissions,
    }, { typ: "spectra-pairing-receipt+jwt", nowDate });
    return {
      receipt,
      pairing: formatPairingResponse(existingPairing),
    };
  }
  if (state.pairings.some((item) => item.pairingId === payload.pairing)) {
    throw new PairingError(409, "PAIRING_EXISTS", "This pairing has already been activated");
  }
  await verifyDpopProof({
    proof: options.dpopProof,
    method: options.method ?? "POST",
    htu: expectedHtu,
    accessToken: pairingToken,
    expectedJkt: cnfJkt,
    now: nowDate,
    scope: `pairing-token:${payload.pairing}`,
    consumeReplay: async (key, expiresAt) => consumeLocalReplay(state, key, expiresAt, nowDate),
  });
  const tokenReplayKey = `pairing-token-jti:${payload.jti}`;
  if (!consumeLocalReplay(state, tokenReplayKey, new Date((payload.exp + 30) * 1000).toISOString(), nowDate)) {
    throw new PairingError(409, "PAIRING_REPLAY", "Pairing token has already been used");
  }
  const serverUrl = expectedServerUrl;
  const record = {
    pairingId: payload.pairing,
    enrollmentId: entry.enrollmentId,
    serverId: state.serverId,
    issuer: entry.issuer,
    workspaceId: entry.workspaceId,
    accountId: identity.accountId,
    oryIssuer: identity.oryIssuer,
    orySubject: identity.orySubject,
    email: identity.email,
    displayName: identity.displayName,
    permissions: entry.approvedPermissions,
    effectivePermissions: localPermissions,
    jkt: cnfJkt,
    tokenJti: payload.jti,
    serverUrl,
    status: "active",
    createdAt: nowDate.toISOString(),
    activatedAt: nowDate.toISOString(),
    lastUsedAt: null,
  };
  const receiptExp = epochSeconds(nowDate) + MAX_PAIRING_TOKEN_TTL_SECONDS;
  const receipt = await signServerJwt(state, {
    aud: entry.issuer,
    sub: payload.pairing,
    exp: receiptExp,
    jti: `receipt_${randomUUID()}`,
    pairing: payload.pairing,
    enrollment_id: entry.enrollmentId,
    nonce: payload.nonce,
    pairing_token_jti: payload.jti,
    server_id: state.serverId,
    server_url: serverUrl,
    server_key_thumbprint: state.identity.keyThumbprint,
    workspace: entry.workspaceId,
    issuer: entry.issuer,
    account_id: identity.accountId,
    ory_issuer: identity.oryIssuer,
    ory_subject: identity.orySubject,
    email: identity.email,
    name: identity.displayName,
    dpop_jkt: cnfJkt,
    permissions: entry.approvedPermissions,
    effective_permissions: localPermissions,
  }, { typ: "spectra-pairing-receipt+jwt", nowDate });
  entry.consumedAt = nowDate.toISOString();
  entry.pairingId = payload.pairing;
  state.pairings.push(record);
  pruneEnrollments(state, nowDate);
  return {
    receipt,
    pairing: formatPairingResponse(record),
  };
}

export async function claimPairing(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl && options.enrollmentId === undefined) {
    throw new PairingError(503, "PAIRING_UNAVAILABLE", "No fetch implementation is available");
  }
  const pairingToken = extractClaimPairingToken(options);
  assertPairingAttemptAllowed(root, options.clientKey, nowDate);
  return await withStateLock(root, async (state) => {
    await withIdentityThumbprints(state);
    await ensureIdentity(state, nowDate);
    await withIdentityThumbprints(state);
    if (options.enrollmentId !== undefined && options.enrollmentId !== null && String(options.enrollmentId).trim() !== "") {
      return await claimEnrollmentPairing(root, state, options, pairingToken, nowDate);
    }
    let pending;
    try {
      pending = validatePairingCodeHash(state, options.code, nowDate);
    } catch (error) {
      recordPairingFailure(root, options.clientKey, nowDate);
      throw error;
    }
    decodeProtectedHeader(pairingToken);
    let unverified;
    try { unverified = decodeJwt(pairingToken); } catch { throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token payload is invalid"); }
    if (unverified.iss !== pending.issuer) {
      throw new PairingError(401, "PAIRING_ISSUER_MISMATCH", "Pairing token issuer does not match the admin-approved issuer");
    }
    if (unverified.workspace !== pending.workspaceId) {
      throw new PairingError(401, "PAIRING_WORKSPACE_MISMATCH", "Pairing token workspace does not match the admin-approved workspace");
    }
    const { payload } = await verifyIssuerJwt(pairingToken, {
      issuer: pending.issuer,
      fetchImpl,
      now: nowDate,
      audience: state.serverId,
    });
    validateTokenTtl(payload, epochSeconds(nowDate));
    if (payload.product !== "spectra" || payload.token_use !== "pairing") {
      throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Token is not a Spectra server pairing token");
    }
    if (payload.server_id !== state.serverId || payload.server_key_thumbprint !== state.identity.keyThumbprint) {
      throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing token is bound to a different evaluation server");
    }
    if (payload.workspace !== pending.workspaceId) {
      throw new PairingError(401, "PAIRING_WORKSPACE_MISMATCH", "Pairing token workspace does not match the admin-approved workspace");
    }
    const expectedServerUrl = pending.serverUrl ?? canonicalServerUrlForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env);
    if (payload.server_url !== expectedServerUrl) {
      throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing token audience URL does not match this evaluation server");
    }
    const audience = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud ?? "")];
    if (!audience.includes(state.serverId) || !audience.includes(expectedServerUrl)) {
      throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing token audience is not bound to this evaluation server");
    }
    if (typeof payload.pairing !== "string" || !payload.pairing || typeof payload.nonce !== "string" || !payload.nonce) {
      throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token binding claims are missing");
    }
    if ([...(state.pairings ?? [])].some((entry) => entry.pairingId === payload.pairing)) {
      throw new PairingError(409, "PAIRING_EXISTS", "This pairing has already been activated");
    }
    const tokenPermissions = validateTokenPermissions(payload.permissions);
    const identity = validateSubjectClaims(payload);
    if (!payload.cnf || typeof payload.cnf !== "object" || typeof payload.cnf.jkt !== "string" || !payload.cnf.jwk) {
      throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token is not DPoP-bound");
    }
    const cnfJwk = normalizePublicJwk(payload.cnf.jwk);
    const cnfJkt = await publicJwkThumbprint(cnfJwk);
    if (cnfJkt !== payload.cnf.jkt) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing token DPoP binding is invalid");
    const expectedHtu = expectedHtuForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env);
    await verifyDpopProof({
      proof: options.dpopProof,
      method: options.method ?? "POST",
      htu: expectedHtu,
      accessToken: pairingToken,
      expectedJkt: cnfJkt,
      now: nowDate,
      scope: `pairing-token:${payload.pairing}`,
      consumeReplay: async (key, expiresAt) => consumeLocalReplay(state, key, expiresAt, nowDate),
    });
    const tokenReplayKey = `pairing-token-jti:${payload.jti}`;
    if (!consumeLocalReplay(state, tokenReplayKey, new Date((payload.exp + 30) * 1000).toISOString(), nowDate)) {
      throw new PairingError(409, "PAIRING_REPLAY", "Pairing token has already been used");
    }
    const localPermissions = intersectPermissions(pending.permissions, tokenPermissions);
    if (localPermissions.length === 0) {
      throw new PairingError(403, "PAIRING_PERMISSIONS_INVALID", "Pairing token grants no permissions allowed by the local ceiling");
    }
    const serverUrl = expectedServerUrl;
    const record = {
      pairingId: payload.pairing,
      serverId: state.serverId,
      issuer: pending.issuer,
      workspaceId: pending.workspaceId,
      accountId: identity.accountId,
      oryIssuer: identity.oryIssuer,
      orySubject: identity.orySubject,
      email: identity.email,
      displayName: identity.displayName,
      permissions: pending.permissions,
      effectivePermissions: localPermissions,
      jkt: cnfJkt,
      tokenJti: payload.jti,
      serverUrl,
      status: "active",
      createdAt: nowDate.toISOString(),
      activatedAt: nowDate.toISOString(),
      lastUsedAt: null,
    };
    const receiptExp = epochSeconds(nowDate) + MAX_PAIRING_TOKEN_TTL_SECONDS;
    const receipt = await signServerJwt(state, {
      aud: pending.issuer,
      sub: payload.pairing,
      exp: receiptExp,
      jti: `receipt_${randomUUID()}`,
      pairing: payload.pairing,
      nonce: payload.nonce,
      pairing_token_jti: payload.jti,
      server_id: state.serverId,
      server_url: serverUrl,
      server_key_thumbprint: state.identity.keyThumbprint,
      workspace: pending.workspaceId,
      issuer: pending.issuer,
      account_id: identity.accountId,
      ory_issuer: identity.oryIssuer,
      ory_subject: identity.orySubject,
      email: identity.email,
      name: identity.displayName,
      dpop_jkt: cnfJkt,
      permissions: pending.permissions,
      effective_permissions: localPermissions,
    }, { typ: "spectra-pairing-receipt+jwt", nowDate });
    pending.usedAt = nowDate.toISOString();
    state.pairings.push(record);
    return {
      receipt,
      pairing: formatPairingResponse(record),
    };
  });
}

export async function authenticatePairingRequest(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) throw new PairingError(503, "PAIRING_UNAVAILABLE", "No fetch implementation is available");
  const authorization = String(options.authorization ?? "");
  const match = /^DPoP\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization.trim());
  if (!match) return null;
  const accessToken = match[1];
  if (!options.dpopProof) throw new PairingError(401, "PAIRING_DPOP_REQUIRED", "A DPoP proof header is required");
  let unverified;
  try { unverified = decodeJwt(accessToken); } catch { throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing access token is invalid"); }
  const pairingId = typeof unverified.pairing === "string" ? unverified.pairing : "";
  if (!pairingId) throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Pairing access token is missing its pairing binding");
  const state = await withIdentityThumbprints(await loadPairingState(root));
  if (!state.identity || !state.serverId) throw new PairingError(401, "PAIRING_DISABLED", "Server pairing is not enabled");
  const record = state.pairings.find((entry) => entry.pairingId === pairingId);
  if (!record) throw new PairingError(401, "PAIRING_UNKNOWN", "Pairing is not registered on this evaluation server");
  if (record.status === "revoked" || record.revokedAt) throw new PairingError(401, "PAIRING_REVOKED", "Pairing has been revoked on this evaluation server");
  if (record.serverId !== state.serverId) throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Pairing belongs to a different evaluation server");
  if (unverified.iss !== record.issuer) throw new PairingError(401, "PAIRING_ISSUER_MISMATCH", "Pairing token issuer does not match the approved issuer");
  const { payload } = await verifyIssuerJwt(accessToken, {
    issuer: record.issuer,
    fetchImpl,
    now: nowDate,
    audience: state.serverId,
  });
  validateTokenTtl(payload, epochSeconds(nowDate));
  if (payload.product !== "spectra" || payload.token_use !== "access") {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Token is not a Spectra server access token");
  }
  if (payload.server_id !== state.serverId) throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Token audience is a different evaluation server");
  if (payload.server_url !== record.serverUrl) throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Token audience URL does not match this evaluation server");
  const audience = Array.isArray(payload.aud) ? payload.aud.map(String) : [String(payload.aud ?? "")];
  if (!audience.includes(state.serverId) || !audience.includes(record.serverUrl)) {
    throw new PairingError(401, "PAIRING_SERVER_MISMATCH", "Token audience is not bound to this evaluation server");
  }
  if (payload.server_key_thumbprint !== state.identity.keyThumbprint) {
    throw new PairingError(401, "PAIRING_SERVER_KEY_ROTATED", "Evaluation server key rotated; refresh the paired server key");
  }
  if (payload.workspace !== record.workspaceId) throw new PairingError(401, "PAIRING_WORKSPACE_MISMATCH", "Token workspace does not match the paired workspace");
  const identity = validateSubjectClaims(payload);
  if (
    identity.accountId !== record.accountId
    || identity.oryIssuer !== record.oryIssuer
    || identity.orySubject !== record.orySubject
    || identity.email !== record.email
  ) {
    throw new PairingError(403, "PAIRING_IDENTITY_MISMATCH", "Token identity does not match the paired individual identity");
  }
  if (!payload.cnf || typeof payload.cnf !== "object" || typeof payload.cnf.jkt !== "string") {
    throw new PairingError(401, "PAIRING_TOKEN_INVALID", "Access token is not DPoP-bound");
  }
  const expectedHtu = expectedHtuForRequest(state, options.requestUrl, options.headers ?? {}, options.env ?? process.env);
  await verifyDpopProof({
    proof: options.dpopProof,
    method: options.method ?? "GET",
    htu: expectedHtu,
    accessToken,
    expectedJkt: payload.cnf.jkt,
    now: nowDate,
    scope: `access:${pairingId}`,
    consumeReplay: async (key, expiresAt) => {
      return await withStateLock(root, async (fresh) => {
        const freshRecord = fresh.pairings.find((entry) => entry.pairingId === pairingId);
        if (!freshRecord || freshRecord.status === "revoked") throw new PairingError(401, "PAIRING_REVOKED", "Pairing has been revoked on this evaluation server");
        const freshResult = consumeLocalReplay(fresh, key, expiresAt, nowDate);
        if (freshResult) {
          const last = freshRecord.lastUsedAt ? Date.parse(freshRecord.lastUsedAt) : 0;
          if (nowDate.getTime() - last > 5_000) freshRecord.lastUsedAt = nowDate.toISOString();
        }
        return freshResult;
      });
    },
  });
  const tokenPermissions = validateTokenPermissions(payload.permissions);
  const effectivePermissions = intersectPermissions(tokenPermissions, record.permissions);
  if (effectivePermissions.length === 0) {
    throw new PairingError(403, "PAIRING_PERMISSION_DENIED", "Token grants no permissions within the local permission ceiling");
  }
  const required = options.requiredPermission ?? requiredPermissionFor(options.method, new URL(options.requestUrl, "http://127.0.0.1").pathname);
  if (!effectivePermissions.includes(required)) {
    throw new PairingError(403, "PAIRING_PERMISSION_DENIED", `Pairing requires the ${required} permission`);
  }
  return {
    kind: "pairing",
    pairingId,
    accountId: identity.accountId,
    oryIssuer: identity.oryIssuer,
    orySubject: identity.orySubject,
    email: identity.email,
    displayName: identity.displayName,
    workspaceId: record.workspaceId,
    issuer: record.issuer,
    serverId: state.serverId,
    serverUrl: record.serverUrl,
    permissions: effectivePermissions,
    tokenPermissions,
    localCeiling: record.permissions,
    jkt: payload.cnf.jkt,
    tokenJti: payload.jti,
    expiresAt: new Date(payload.exp * 1000).toISOString(),
  };
}

export async function revokeLocalPairing(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  const pairingId = String(options.pairingId ?? "").trim();
  if (!pairingId) throw new PairingError(400, "PAIRING_ID_REQUIRED", "pairingId is required");
  return await withStateLock(root, async (state) => {
    const record = state.pairings.find((entry) => entry.pairingId === pairingId);
    if (!record) throw new PairingError(404, "PAIRING_NOT_FOUND", "Pairing was not found on this evaluation server");
    if (record.status !== "revoked") {
      record.status = "revoked";
      record.revokedAt = nowDate.toISOString();
      record.revokedReason = typeof options.reason === "string" ? options.reason.trim().slice(0, 300) : undefined;
      record.revokedBy = typeof options.actor === "string" ? options.actor.trim().slice(0, 200) : "local-admin";
    }
    return {
      pairingId: record.pairingId,
      status: record.status,
      revokedAt: record.revokedAt,
      workspaceId: record.workspaceId,
      issuer: record.issuer,
    };
  });
}

export async function revokePendingPairingCode(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  const codeId = String(options.codeId ?? "").trim();
  return await withStateLock(root, async (state) => {
    const entry = state.pendingCodes.find((item) => item.id === codeId);
    if (!entry) throw new PairingError(404, "PAIRING_CODE_NOT_FOUND", "Pending pairing code was not found");
    entry.revokedAt = nowDate.toISOString();
    return { id: entry.id, revokedAt: entry.revokedAt };
  });
}

export async function rotateServerIdentityKey(root, options = {}) {
  const nowDate = normalizeTime(options.now);
  return await withStateLock(root, async (state) => {
    await withIdentityThumbprints(state);
    if (!state.identity || !state.serverId) throw new PairingError(409, "PAIRING_IDENTITY_MISSING", "Initialize pairing before rotating the server identity");
    const previous = state.identity;
    const previousThumbprint = previous.keyThumbprint;
    const generated = generateEs256Identity();
    const nextThumbprint = await publicJwkThumbprint(generated.publicJwk);
    if (nextThumbprint === previousThumbprint) throw new PairingError(500, "PAIRING_KEY_INVALID", "Generated a duplicate server identity key");
    const claims = {
      iss: state.serverId,
      aud: state.serverId,
      sub: "server-key-rotation",
      server_id: state.serverId,
      from_thumbprint: previousThumbprint,
      to_thumbprint: nextThumbprint,
      to_public_jwk: generated.publicJwk,
      iat: epochSeconds(nowDate),
      jti: `rotation_${randomUUID()}`,
    };
    const proof = await signCompactJwt(claims, {
      alg: "ES256",
      typ: "spectra-server-key-rotation+jwt",
      kid: previous.kid,
      privateJwk: previous.privateJwk,
    });
    state.rotationProofs.push({
      proof,
      fromThumbprint: previousThumbprint,
      toThumbprint: nextThumbprint,
      createdAt: nowDate.toISOString(),
    });
    state.identity = {
      kid: generated.kid,
      publicJwk: generated.publicJwk,
      privateJwk: generated.privateJwk,
      keyThumbprint: nextThumbprint,
      createdAt: nowDate.toISOString(),
      rotatedAt: nowDate.toISOString(),
    };
    return {
      serverId: state.serverId,
      previousKeyThumbprint: previousThumbprint,
      keyThumbprint: nextThumbprint,
      publicJwk: generated.publicJwk,
      rotationProof: proof,
      rotationProofs: state.rotationProofs.map((entry) => ({ proof: entry.proof, fromThumbprint: entry.fromThumbprint, toThumbprint: entry.toThumbprint, createdAt: entry.createdAt })),
    };
  });
}

export function pairingPublicStatus(status) {
  return {
    enabled: status.enabled,
    serverId: status.serverId,
    serverName: status.serverName,
    publicUrl: status.publicUrl,
    keyThumbprint: status.keyThumbprint,
  };
}
