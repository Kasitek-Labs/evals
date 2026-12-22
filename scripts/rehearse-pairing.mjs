#!/usr/bin/env node
/**
 * Real end-to-end rehearsal for standalone Spectra server pairing.
 *
 * Starts a real standalone evals server, a real hosted Spectra API and Vite
 * frontend with an isolated data root (and optional isolated Postgres), then
 * drives Chromium through pairing, DPoP refresh, relay/rotation, reload,
 * logout/login recovery, local admin revocation, read-only ceilings and
 * dual-side revocation. No production services or real data are used.
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const evalsRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(evalsRoot, "..");
const kastekRoot = resolve(process.env.KASTEK_ROOT || join(repoRoot, "kastek"));
const webDir = join(kastekRoot, "products", "spectra", "web");
const apiDir = join(kastekRoot, "products", "spectra", "api");
const cliPath = process.env.EVALS_CLI || join(evalsRoot, "packages", "cli", "dist", "cli.js");
const outPath = resolve(process.env.PAIRING_E2E_OUT || join(evalsRoot, "evidence", "server-pairing", "verification.json"));
const artifactDir = await mkdtemp(join(tmpdir(), "pairing-rehearsal-"));
const evalsDataDir = join(artifactDir, "evals-data");
const spectraArtifactDir = join(artifactDir, "spectra-artifacts");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

async function freePort(preferred) {
  return await new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", () => {
      const fallback = createServer();
      fallback.unref();
      fallback.on("error", reject);
      fallback.listen(0, "127.0.0.1", () => {
        const port = fallback.address().port;
        fallback.close(() => resolvePort(port));
      });
    });
    server.listen(preferred, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

const webPort = await freePort(Number(arg("web-port", process.env.PAIRING_E2E_WEB_PORT ?? 3195)));
const apiPort = await freePort(Number(arg("api-port", process.env.PAIRING_E2E_API_PORT ?? 4195)));
const evalsPort = await freePort(Number(arg("evals-port", process.env.PAIRING_E2E_EVALS_PORT ?? 4395)));
const webOrigin = `http://127.0.0.1:${webPort}`;
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const evalsOrigin = `http://127.0.0.1:${evalsPort}`;
const databaseUrl = arg("database-url", process.env.SPECTRA_TEST_DATABASE_URL ?? "");

if (!existsSync(cliPath)) throw new Error(`evals CLI build is missing at ${cliPath}; run pnpm build first`);
if (!existsSync(join(webDir, "node_modules", "@playwright", "test", "index.mjs"))) {
  throw new Error(`Spectra web dependencies are missing at ${webDir}; run pnpm install`);
}

const children = [];
const logs = new Map();

function startProcess(label, command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env ?? {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const append = (chunk) => {
    output += chunk.toString();
    if (output.length > 80_000) output = output.slice(-80_000);
    logs.set(label, output);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  children.push(child);
  return child;
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      resolveStop();
    }, 3_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
  });
}

async function waitForUrl(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (response.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${url}`);
}

function runCli(args) {
  const output = execFileSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
  const parsed = JSON.parse(output.trim().split("\n").at(-1));
  if (!parsed.ok) throw new Error(`evals CLI failed: ${JSON.stringify(parsed)}`);
  return parsed.data;
}

const checks = [];
function check(name, condition, detail = "") {
  if (!condition) throw new Error(`check failed: ${name}${detail ? ` — ${detail}` : ""}`);
  checks.push({ name, ok: true, ...(detail ? { detail } : {}) });
}

let browser;
let activePage = null;
let apiProcess;
let webProcess;
let evalsProcess;
try {
  await mkdir(evalsDataDir, { recursive: true });
  await mkdir(spectraArtifactDir, { recursive: true });
  execFileSync(process.execPath, [cliPath, "init", evalsDataDir, "--json"], { encoding: "utf8" });

  apiProcess = startProcess("spectra-api", process.execPath, ["--import", "tsx", "src/composition/server.ts"], {
    cwd: apiDir,
    env: {
      NODE_ENV: "development",
      HOST: "127.0.0.1",
      PORT: String(apiPort),
      ...(databaseUrl
        ? { SPECTRA_STORE: "postgres", SPECTRA_DATABASE_URL: databaseUrl }
        : { SPECTRA_STORE: "memory" }),
      SPECTRA_AUTH_MODE: "development",
      SPECTRA_SECRET_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      SPECTRA_ARTIFACT_DIR: spectraArtifactDir,
      SPECTRA_PAIRING_ISSUER: webOrigin,
      SPECTRA_PAIRING_ACCESS_TTL_SECONDS: "30",
      SPECTRA_EMBED_WORKER: "false",
    },
  });
  webProcess = startProcess("spectra-web", process.execPath, [join(webDir, "node_modules", "vite", "bin", "vite.js"), "--host", "127.0.0.1"], {
    cwd: webDir,
    env: {
      SPECTRA_API_PROXY_TARGET: apiOrigin,
      SPECTRA_WEB_PORT: String(webPort),
    },
  });
  evalsProcess = startProcess("evals-server", process.execPath, [cliPath, "serve", "--host", "127.0.0.1", "--port", String(evalsPort), "--data-dir", evalsDataDir], {
    cwd: evalsRoot,
    env: {
      EVALS_DATA_DIR: evalsDataDir,
      EVALS_CORS_ORIGINS: webOrigin,
    },
  });
  await Promise.all([
    waitForUrl(`${apiOrigin}/health`),
    waitForUrl(`${webOrigin}/`),
    waitForUrl(`${evalsOrigin}/api/capabilities`),
  ]);
  check("isolated local services started", true, databaseUrl ? "Spectra API Postgres isolated database" : "Spectra API memory store");

  const { chromium } = await import(pathToFileURL(join(webDir, "node_modules", "@playwright", "test", "index.mjs")).href);
  browser = await chromium.launch({ headless: true });

  const newPage = async () => {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    const responses = [];
    page.on("response", (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith("/api/workspaces/")) responses.push({ method: response.request().method(), path: url.pathname, status: response.status() });
    });
    return { context, page, responses };
  };

  const signIn = async (page, email, name) => {
    await page.goto(`${webOrigin}/login`);
    const emailField = page.getByLabel("Email");
    await emailField.waitFor();
    await emailField.fill(email);
    await page.getByLabel("Display name").fill(name);
    await page.getByRole("button", { name: "Continue to workspace" }).click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"));
    await page.locator("h1").first().waitFor();
    const session = await page.evaluate(async () => {
      const identity = localStorage.getItem("spectra.devIdentity.v1");
      const parsed = identity ? JSON.parse(identity) : null;
      const headers = { accept: "application/json" };
      if (parsed?.email) headers["x-spectra-account-email"] = parsed.email;
      if (parsed?.name) headers["x-spectra-account-name"] = parsed.name;
      const response = await fetch("/api/session", { credentials: "include", headers });
      return await response.json();
    });
    return { account: session.account, workspaceId: session.workspaces[0].id };
  };

  const pairingCode = (workspaceId, permissions) =>
    runCli([
      "pairing", "init",
      "--issuer", webOrigin,
      "--workspace", workspaceId,
      "--permissions", permissions.join(","),
      "--server-url", evalsOrigin,
      "--data-dir", evalsDataDir,
      "--json",
    ]);

  const pair = async (page, name, code) => {
    await page.goto(`${webOrigin}/servers`);
    await page.getByRole("heading", { name: "Pair a Spectra evaluation server" }).waitFor();
    await page.getByLabel("Display name (optional)").fill(name);
    await page.getByLabel("Server URL").fill(evalsOrigin);
    await page.getByLabel("Pairing code").fill(code);
    await page.getByRole("button", { name: "Pair server and open workspace" }).click();
    await page.waitForURL("**/direct", { timeout: 15_000 });
    await page.locator(".direct-name", { hasText: name }).waitFor();
    await page.getByRole("heading", { name: "Local workspace" }).waitFor();
  };

  const storageDump = (page) => page.evaluate(() => `${JSON.stringify({ ...localStorage })}\n${JSON.stringify({ ...sessionStorage })}\n${document.cookie}`);

  const readIdb = (page) => page.evaluate(async () => {
    const db = await new Promise((resolveDb, reject) => {
      const request = indexedDB.open("spectra.dpop.v1", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("keys", { keyPath: "pairingId" });
      request.onsuccess = () => resolveDb(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = await new Promise((resolveRecords, reject) => {
      const tx = db.transaction("keys", "readonly");
      const request = tx.objectStore("keys").getAll();
      request.onsuccess = () => resolveRecords(request.result);
      request.onerror = () => reject(request.error);
    });
    const key = records[0]?.privateKey;
    let exportable = true;
    try { await crypto.subtle.exportKey("jwk", key); } catch { exportable = false; }
    return {
      count: records.length,
      extractable: key?.extractable ?? null,
      exportable,
      publicJwk: records[0]?.publicJwk ?? null,
    };
  });

  const { page, responses } = await newPage();
  activePage = page;
  const identity = await signIn(page, `pairing.rehearsal.${Date.now()}@example.com`, "Pairing Rehearsal");

  // Wrong pairing code is rejected without saving anything.
  const firstCode = pairingCode(identity.workspaceId, ["read", "run", "write"]);
  await page.goto(`${webOrigin}/servers`);
  await page.getByRole("heading", { name: "Pair a Spectra evaluation server" }).waitFor();
  await page.getByLabel("Display name (optional)").fill("Real evals server");
  await page.getByLabel("Server URL").fill(evalsOrigin);
  await page.getByLabel("Pairing code").fill("spc_wrong_rehearsal_code");
  await page.getByRole("button", { name: "Pair server and open workspace" }).click();
  await page.getByRole("alert").filter({ hasText: /invalid or expired/i }).waitFor();
  check("wrong one-time code rejected", (await page.getByText("No paired servers yet.").count()) === 1);

  await pair(page, "Real evals server", firstCode.code);
  await page.getByText("Starter smoke suite").first().waitFor();
  const storage1 = await storageDump(page);
  check("browser storage has no code/token/raw key", !storage1.includes(firstCode.code) && !/accessToken|privateKey|pairingToken|"d":/.test(storage1));
  const idb1 = await readIdb(page);
  check("browser DPoP key is non-extractable IndexedDB key", idb1.count === 1 && idb1.extractable === false && idb1.exportable === false);

  await page.getByRole("button", { name: "Run suite on this server" }).click();
  const runResult = page.locator(".direct-run-result");
  await runResult.locator(".status-pill.status-completed").waitFor({ timeout: 30_000 });
  check("run executes on real evals server with paired DPoP access", (await runResult.innerText()).includes("100%"));

  await page.reload();
  await page.waitForURL("**/direct");
  await page.locator(".direct-name", { hasText: "Real evals server" }).waitFor();
  await page.getByRole("heading", { name: "Local workspace" }).waitFor();
  check("reload restores paired workspace without code or key paste", true);

  // Access token TTL is 30s in this rehearsal; wait past expiry and verify silent DPoP renewal.
  const tokenCallsBefore = responses.filter((entry) => entry.path.endsWith("/token") && entry.status === 200).length;
  await page.waitForTimeout(34_000);
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.waitForTimeout(1_200);
  const tokenCallsAfter = responses.filter((entry) => entry.path.endsWith("/token") && entry.status === 200).length;
  check("expired short-lived access token renews via Spectra with DPoP proof", tokenCallsAfter > tokenCallsBefore, `${tokenCallsBefore} -> ${tokenCallsAfter} token issuances`);

  // Server identity rotation: browser detects the rotated server key and refreshes the Spectra public key.
  const rotationProofsBefore = responses.filter((entry) => entry.path.endsWith("/rotate-server-key") && entry.status === 200).length;
  const rotatedServer = runCli(["pairing", "rotate-key", "--data-dir", evalsDataDir, "--json"]);
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.getByText("Starter smoke suite").first().waitFor();
  await page.waitForTimeout(1_000);
  const rotationProofsAfter = responses.filter((entry) => entry.path.endsWith("/rotate-server-key") && entry.status === 200).length;
  check("server identity key rotation recovers automatically", rotationProofsAfter > rotationProofsBefore && Boolean(rotatedServer.keyThumbprint));

  // Browser DPoP key rotation.
  await page.getByRole("link", { name: "Connection details" }).click();
  await page.waitForURL("**/direct/connection");
  await page.getByRole("button", { name: "Rotate browser key" }).click();
  await page.getByText(/Browser DPoP key rotated/).waitFor();
  await page.getByRole("button", { name: "Test connection" }).click();
  await page.getByText(/Connection OK/).waitFor();
  const idb2 = await readIdb(page);
  check("browser DPoP key rotation changes non-extractable key", idb2.count === 1 && idb2.extractable === false && idb2.publicJwk.x !== idb1.publicJwk.x);

  // Logout clears direct memory/active pointer; sign back in and reconnect saved pairing without a code or key.
  await page.locator(".sidebar-foot").getByRole("button", { name: "Disconnect", exact: true }).click();
  await page.waitForURL("**/servers");
  await page.goto(`${webOrigin}/overview`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(/\/login/);
  const afterLogout = await page.evaluate(() => ({ active: localStorage.getItem("spectra.activePairing.v1"), saved: localStorage.getItem("spectra.pairings.v1"), idb: "pending" }));
  check("logout clears active pointer while keeping saved pairing metadata", afterLogout.active === null && Boolean(afterLogout.saved));
  await signIn(page, identity.account.email, identity.account.displayName);
  await page.goto(`${webOrigin}/servers`);
  const row = page.locator(".connection-row", { hasText: "Real evals server" });
  await row.getByRole("button", { name: "Connect", exact: true }).click();
  await page.waitForURL("**/direct");
  await page.getByRole("heading", { name: "Local workspace" }).waitFor();
  check("sign back in and reconnect saved pairing without pasting a key", true);

  // Local evaluation-server admin revocation clears the browser memory/state on next request.
  const statusBeforeAdminRevoke = runCli(["pairing", "status", "--data-dir", evalsDataDir, "--json"]);
  const activePairing = statusBeforeAdminRevoke.pairings.find((entry) => entry.status === "active");
  check("pairing recorded on evaluation server as active", Boolean(activePairing));
  runCli(["pairing", "revoke", activePairing.pairingId, "--reason", "rehearsal admin revoke", "--data-dir", evalsDataDir, "--json"]);
  await page.getByRole("button", { name: "Refresh" }).click();
  await page.waitForURL("**/servers?revoked=1", { timeout: 15_000 });
  await page.getByText(/revoked or is no longer valid/i).waitFor();
  const afterAdminRevoke = await storageDump(page);
  check("server-side revocation clears browser pairing state and memory", !afterAdminRevoke.includes("Real evals server"));
  await page.waitForTimeout(400);
  const idbAfterRevoke = await readIdb(page);
  check("server-side revocation deletes browser DPoP key", idbAfterRevoke.count === 0);

  // Wrong workspace code is rejected before any pairing request is created.
  const wrongWorkspaceCode = pairingCode(identity.workspaceId, ["read"]);
  const other = await newPage();
  await signIn(other.page, `pairing.other.${Date.now()}@example.com`, "Other Workspace User");
  await other.page.goto(`${webOrigin}/servers`);
  await other.page.getByRole("heading", { name: "Pair a Spectra evaluation server" }).waitFor();
  await other.page.getByLabel("Server URL").fill(evalsOrigin);
  await other.page.getByLabel("Pairing code").fill(wrongWorkspaceCode.code);
  await other.page.getByRole("button", { name: "Pair server and open workspace" }).click();
  await other.page.getByRole("alert").filter({ hasText: /different workspace/i }).waitFor();
  check("pairing code for another workspace is rejected", (await other.page.getByText("No paired servers yet.").count()) === 1);
  runCli(["pairing", "revoke-code", wrongWorkspaceCode.codeId, "--data-dir", evalsDataDir, "--json"]);
  await other.context.close();

  // Read-only local ceiling hides run action and both-sides manual revoke removes the pairing.
  const readOnlyCode = pairingCode(identity.workspaceId, ["read"]);
  await pair(page, "Read-only server", readOnlyCode.code);
  await page.getByText("Starter smoke suite").first().waitFor();
  const runButton = page.getByRole("button", { name: "Read-only pairing" });
  check("read-only local ceiling disables run action in UI", await runButton.isDisabled());
  await page.getByRole("link", { name: "Connection details" }).click();
  await page.waitForURL("**/direct/connection");
  await page.getByRole("heading", { name: "Saved pairing metadata" }).waitFor();
  const detailText = await page.locator("body").innerText();
  check("connection details show read-only permission ceiling", detailText.toLowerCase().includes("permissions") && detailText.toLowerCase().includes("read"));
  await page.getByRole("button", { name: "Revoke pairing" }).click();
  await page.getByRole("dialog", { name: /Revoke pairing/ }).getByRole("button", { name: "Revoke pairing" }).click();
  await page.waitForURL(`${webOrigin}/servers`);
  await page.getByText("Pairing revoked on both sides.").waitFor();
  const finalStatus = runCli(["pairing", "status", "--data-dir", evalsDataDir, "--json"]);
  check("manual revocation revoked local pairing", finalStatus.pairings.every((entry) => entry.status !== "active"));
  check("manual revocation removed saved pairing and browser key", (await readIdb(page)).count === 0 && (await page.getByText("No paired servers yet.").count()) === 1);
  await page.context().close();

  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify({
    schemaVersion: "1.0",
    rehearsedAt: new Date().toISOString(),
    services: {
      spectraWeb: webOrigin,
      spectraApi: apiOrigin,
      evalsServer: evalsOrigin,
      spectraStore: databaseUrl ? "isolated-postgres" : "isolated-memory",
      evalsDataDir: "temporary isolated directory",
    },
    checks,
  }, null, 2)}\n`, "utf8");
  console.log(`server pairing rehearsal passed: ${checks.length} checks`);
  console.log(`evidence: ${outPath}`);
} catch (error) {
  if (activePage) {
    try {
      console.error("--- active page ---\n" + (await activePage.locator("body").innerText()).slice(0, 2000));
      console.error("alerts: " + JSON.stringify(await activePage.getByRole("alert").allInnerTexts()));
      console.error("storage: " + JSON.stringify(await activePage.evaluate(() => ({ ...localStorage }))));
    } catch { /* ignore */ }
  }
  for (const [label, output] of logs.entries()) {
    console.error(`--- ${label} ---\n${output.slice(-4_000)}`);
  }
  throw error;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  await stopProcess(evalsProcess);
  await stopProcess(webProcess);
  await stopProcess(apiProcess);
}
