import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });

const dirs: string[] = [];
const previous = {
  publicUrl: process.env.EVALS_PUBLIC_URL,
  enrollToken: process.env.EVALS_ENROLL_TOKEN,
  enrollIssuer: process.env.EVALS_ENROLL_ISSUER,
};

afterEach(async () => {
  logs.length = 0;
  if (previous.publicUrl === undefined) delete process.env.EVALS_PUBLIC_URL;
  else process.env.EVALS_PUBLIC_URL = previous.publicUrl;
  if (previous.enrollToken === undefined) delete process.env.EVALS_ENROLL_TOKEN;
  else process.env.EVALS_ENROLL_TOKEN = previous.enrollToken;
  if (previous.enrollIssuer === undefined) delete process.env.EVALS_ENROLL_ISSUER;
  else process.env.EVALS_ENROLL_ISSUER = previous.enrollIssuer;
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "evals-pairing-cli-"));
  dirs.push(dir);
  return dir;
}

function lastJson<T = unknown>(): T {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  if (!line) throw new Error(`no JSON output: ${logs.join("\n")}`);
  return JSON.parse(line) as T;
}

describe("evals CLI server pairing", () => {
  it("initiates an expiring exact-approval one-time code, reports status, revokes codes/pairings and rotates the server identity key", async () => {
    const root = await tempDir();
    const issuer = "https://spectra.example.test";
    const workspace = "11111111-1111-4111-8111-111111111111";
    const status0 = await main(["pairing", "status", "--data-dir", root, "--json"]);
    expect(status0).toBe(0);
    expect(lastJson<{ data: { enabled: boolean } }>().data.enabled).toBe(false);

    logs.length = 0;
    const initialized = await main([
      "pairing", "init",
      "--issuer", issuer,
      "--workspace", workspace,
      "--permissions", "read,run",
      "--ttl", "120",
      "--server-url", "https://evals.example.test/base",
      "--data-dir", root,
      "--json",
    ]);
    expect(initialized).toBe(0);
    const created = lastJson<{ ok: boolean; data: { code: string; codeId: string; expiresAt: string; issuer: string; workspaceId: string; permissions: string[]; serverId: string; keyThumbprint: string; serverUrl: string } }>();
    expect(created.ok).toBe(true);
    expect(created.data.code).toMatch(/^spc_/);
    expect(created.data.permissions).toEqual(["read", "run"]);
    expect(created.data.issuer).toBe(issuer);
    expect(created.data.workspaceId).toBe(workspace);
    expect(created.data.serverUrl).toBe("https://evals.example.test/base");
    expect(Date.parse(created.data.expiresAt) - Date.now()).toBeLessThanOrEqual(121_000);
    const rawState = await readFile(join(root, ".runtime", "pairing", "state.json"), "utf8");
    expect(rawState.includes(created.data.code)).toBe(false);
    expect(rawState.includes("privateJwk")).toBe(true);

    logs.length = 0;
    expect(await main(["pairing", "status", "--data-dir", root, "--json"])).toBe(0);
    const status = lastJson<{ data: { enabled: boolean; pendingCodes: Array<{ id: string; permissions: string[] }>; pairings: unknown[] } }>().data;
    expect(status.enabled).toBe(true);
    expect(status.pendingCodes).toHaveLength(1);
    expect(status.pendingCodes[0]!.id).toBe(created.data.codeId);
    expect(status.pendingCodes[0]!.permissions).toEqual(["read", "run"]);

    logs.length = 0;
    expect(await main(["pairing", "revoke-code", created.data.codeId, "--data-dir", root, "--json"])).toBe(0);
    expect(lastJson<{ ok: boolean }>().ok).toBe(true);

    logs.length = 0;
    expect(await main(["pairing", "rotate-key", "--data-dir", root, "--json"])).toBe(0);
    const rotated = lastJson<{ ok: boolean; data: { previousKeyThumbprint: string; keyThumbprint: string; rotationProof: string } }>().data;
    expect(rotated.keyThumbprint).not.toBe(created.data.keyThumbprint);
    expect(rotated.previousKeyThumbprint).toBe(created.data.keyThumbprint);
    expect(rotated.rotationProof.split(".")).toHaveLength(3);

    logs.length = 0;
    expect(await main(["pairing", "revoke", "00000000-0000-4000-8000-000000000000", "--data-dir", root, "--json"])).toBe(1);
    expect(lastJson<{ ok: boolean; error: { code: string } }>().ok).toBe(false);
  });

  it("rejects invalid permission names and missing approval bindings", async () => {
    const root = await tempDir();
    logs.length = 0;
    const invalid = await main(["pairing", "init", "--issuer", "https://spectra.example.test", "--workspace", "ws-1", "--permissions", "everything", "--data-dir", root, "--json"]);
    expect(invalid).toBe(1);
    expect(lastJson<{ error: { code: string } }>().error.code).toBe("PAIRING_PERMISSIONS_INVALID");
    logs.length = 0;
    await expect(main(["pairing", "init", "--issues", "missing", "--data-dir", root, "--json"])).rejects.toThrow(/requires --issuer/);
  });

  it("enrolls via --token-stdin and EVALS_ENROLL_TOKEN without leaking the token", async () => {
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pub = pair.publicKey.export({ format: "jwk" });
    const enrollmentId = randomUUID();
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const stdinToken = `spe_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const envToken = `spe_${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const validTokens = new Set([stdinToken, envToken]);
    const claimedTokens: string[] = [];

    const mockServer = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      if (url.pathname === "/.well-known/spectra-server-pairing") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          issuer: origin,
          jwks_uri: `${origin}/.well-known/spectra-server-pairing/jwks`,
          product: "spectra",
          enrollment_protocol_version: "1.0",
          enrollment_inspect_url: `${origin}/api/server-enrollments/inspect`,
          enrollment_claim_url: `${origin}/api/server-enrollments/claim`,
          enrollment_token_ttl_seconds: 300,
        }));
        return;
      }
      if (url.pathname === "/.well-known/spectra-server-pairing/jwks") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: pub.x, y: pub.y, kid: "cli-test-1", alg: "ES256", use: "sig" }] }));
        return;
      }
      if (url.pathname === "/api/server-enrollments/inspect") {
        if (!validTokens.has(body.token)) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "INVALID_TOKEN", message: `invalid ${body.token}` } }));
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          enrollmentId,
          product: "spectra",
          issuer: origin,
          workspaceId,
          workspaceName: "CLI Test Workspace",
          name: "CLI Eval Server",
          expectedServerUrl: null,
          requestedPermissions: ["read", "run"],
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          approvalUrl: `${origin}/servers?enrollment=${enrollmentId}`,
        }));
        return;
      }
      if (url.pathname === "/api/server-enrollments/claim") {
        claimedTokens.push(body.token);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          enrollmentId,
          status: "awaiting_confirmation",
          approvalUrl: `${origin}/servers?enrollment=${enrollmentId}`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    await new Promise<void>((resolveListen) => mockServer.listen(0, "127.0.0.1", () => resolveListen()));
    const address = mockServer.address() as { port: number };
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      // 1. Spawn built CLI binary with --token-stdin taking precedence over EVALS_ENROLL_TOKEN.
      const root1 = await tempDir();
      const cliBin = resolve(fileURLToPath(new URL("../dist/cli.js", import.meta.url)));
      const runStdin = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
        const child = spawn(process.execPath, [
          cliBin, "pairing", "enroll",
          "--issuer", origin,
          "--server-url", "https://evals.example.test",
          "--name", "CLI Node",
          "--data-dir", root1,
          "--token-stdin",
          "--yes",
        ], {
          env: { ...process.env, EVALS_ENROLL_TOKEN: envToken },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
        child.stdin.end(`${stdinToken}\n`);
        child.on("close", (code) => resolveRun({ code, stdout, stderr }));
      });
      expect(runStdin.code).toBe(0);
      expect(claimedTokens).toEqual([stdinToken]);
      expect(runStdin.stdout).toContain("CLI Test Workspace");
      expect(runStdin.stdout).toContain(workspaceId);
      expect(runStdin.stdout).toContain("spectra");
      expect(runStdin.stdout).toContain("read, run");
      expect(runStdin.stdout).toContain("https://evals.example.test");
      expect(runStdin.stdout).toContain(`${origin}/servers?enrollment=${enrollmentId}`);
      expect(runStdin.stdout).not.toContain(stdinToken);
      expect(runStdin.stderr).not.toContain(stdinToken);
      expect(runStdin.stdout).not.toContain(envToken);
      const state1 = await readFile(join(root1, ".runtime", "pairing", "state.json"), "utf8");
      expect(state1).not.toContain(stdinToken);
      expect(state1).toContain(createHash("sha256").update(stdinToken).digest("hex"));

      // 2. In-process main() using EVALS_ENROLL_TOKEN env and --json.
      const root2 = await tempDir();
      process.env.EVALS_ENROLL_TOKEN = envToken;
      logs.length = 0;
      const code2 = await main([
        "pairing", "enroll",
        "--issuer", origin,
        "--server-url", "https://evals2.example.test",
        "--permissions", "read",
        "--data-dir", root2,
        "--yes",
        "--json",
      ]);
      expect(code2).toBe(0);
      const enrolled2 = lastJson<{ ok: boolean; data: { enrollmentId: string; status: string; approvedPermissions: string[]; approvalUrl: string } }>();
      expect(enrolled2.ok).toBe(true);
      expect(enrolled2.data.enrollmentId).toBe(enrollmentId);
      expect(enrolled2.data.status).toBe("awaiting_confirmation");
      expect(enrolled2.data.approvedPermissions).toEqual(["read"]);
      expect(logs.join("\n")).not.toContain(envToken);
      expect(claimedTokens).toEqual([stdinToken, envToken]);

      // Status reports pending enrollment without leaking tokenHash.
      logs.length = 0;
      expect(await main(["pairing", "status", "--data-dir", root2, "--json"])).toBe(0);
      const status2 = lastJson<{ data: { pendingEnrollments: Array<Record<string, unknown>> } }>().data;
      expect(status2.pendingEnrollments).toHaveLength(1);
      expect(status2.pendingEnrollments[0]!.enrollmentId).toBe(enrollmentId);
      expect("tokenHash" in status2.pendingEnrollments[0]!).toBe(false);

      // Missing --issuer fails cleanly.
      logs.length = 0;
      await expect(main(["pairing", "enroll", "--data-dir", root2, "--yes"])).rejects.toThrow(/requires --issuer/);
      // Missing --server-url fails cleanly with SERVER_URL_REQUIRED.
      const root3 = await tempDir();
      logs.length = 0;
      const missingUrlCode = await main(["pairing", "enroll", "--issuer", origin, "--data-dir", root3, "--yes", "--json"]);
      expect(missingUrlCode).toBe(1);
      expect(lastJson<{ error: { code: string } }>().error.code).toBe("SERVER_URL_REQUIRED");
    } finally {
      await new Promise<void>((resolveClose) => mockServer.close(() => resolveClose()));
    }
  });
});
