import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
const errors: string[] = [];
vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });
vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.join(" ")); });

const dirs: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];
const previousEnv = {
  results: process.env.EVALS_RESULTS_DIR,
  workspace: process.env.EVALS_WORKSPACE_ID,
  actor: process.env.EVALS_ACTOR,
  secrets: process.env.EVALS_SECRETS_KEY,
};

afterEach(async () => {
  logs.length = 0;
  errors.length = 0;
  for (const [key, value] of Object.entries({
    EVALS_RESULTS_DIR: previousEnv.results,
    EVALS_WORKSPACE_ID: previousEnv.workspace,
    EVALS_ACTOR: previousEnv.actor,
    EVALS_SECRETS_KEY: previousEnv.secrets,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise((resolve) => server.close(() => resolve()));
  }
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "evals-cli-connection-"));
  dirs.push(dir);
  process.env.EVALS_RESULTS_DIR = join(dir, "results");
  process.env.EVALS_WORKSPACE_ID = "ws-test";
  process.env.EVALS_ACTOR = "cli-tester";
  process.env.EVALS_SECRETS_KEY = "cli-test-vault-key";
  return dir;
}

function lastJson<T = unknown>(): T {
  const line = [...logs].reverse().find((entry) => entry.trim().startsWith("{"));
  if (!line) throw new Error(`no JSON output; logs=${logs.join("\n")} errors=${errors.join("\n")}`);
  return JSON.parse(line) as T;
}

function clearLogs(): void {
  logs.length = 0;
  errors.length = 0;
}

describe("evals CLI workspace connection workflow", () => {
  it("creates, probes, rotates, reauthorizes, revokes, audits, and deletes a workspace connection without leaking secrets", async () => {
    const dir = await tempDir();
    const db = join(dir, "evals.db");
    const probeCalls: string[] = [];
    const server = createServer((request, response) => {
      probeCalls.push(`${request.method} ${request.url}`);
      response.writeHead(200, { "content-type": "application/json" });
      if (request.url === "/health") response.end(JSON.stringify({ ok: true }));
      else if (request.url === "/v1/auth/me") {
        response.end(JSON.stringify({
          tenantId: "tenant-cli",
          principalId: "principal-cli",
          serverVersion: "0.2.0",
          grants: ["agents:read"],
        }));
      } else if (request.url === "/v1/agents") response.end(JSON.stringify({ agents: [] }));
      else response.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    const port = server.address().port;

    const connectionPath = join(dir, "connection.json");
    await writeFile(connectionPath, JSON.stringify({
      id: "conn-agent-cli",
      name: "CLI agent test server",
      kind: "agent-server",
      service: "kasitek-agents",
      destination: `http://127.0.0.1:${port}`,
      authType: "bearer",
      accountId: "principal-cli",
      tenantId: "tenant-cli",
      scopes: ["agents:read"],
      secret: "initial-secret-value",
      owner: "cli-tester",
    }), "utf8");

    clearLogs();
    expect(await main(["workspace-connection", "save", connectionPath, "--db", db, "--json"])).toBe(0);
    const saved = lastJson<{ ok: boolean; data: { record: Record<string, unknown> } }>();
    expect(saved.ok).toBe(true);
    expect(saved.data.record).toMatchObject({
      id: "conn-agent-cli",
      revision: 1,
      status: "active",
      hasSecret: true,
      secretVersion: 1,
      secretRef: "vault:workspace/conn-agent-cli",
    });
    expect(JSON.stringify(saved)).not.toContain("initial-secret-value");
    expect(JSON.stringify(saved)).not.toContain("encryptedSecret");

    clearLogs();
    expect(await main(["workspace-connection", "list", "--db", db, "--json"])).toBe(0);
    const listed = lastJson<{ data: { connections: Array<{ id: string; maskedSecret: string }> } }>();
    expect(listed.data.connections.map((entry) => entry.id)).toEqual(["conn-agent-cli"]);
    expect(listed.data.connections[0]!.maskedSecret).toMatch(/^••••/);

    clearLogs();
    expect(await main(["workspace-connection", "test", "conn-agent-cli", "--allowed-destination", `127.0.0.1:${port}`, "--db", db, "--json"])).toBe(0);
    const tested = lastJson<{ ok: boolean; data: { ok: boolean; blockers: string[]; fingerprint: string; observed: { tenantId: string; accountId: string } } }>();
    expect(tested.ok).toBe(true);
    expect(tested.data.ok).toBe(true);
    expect(tested.data.blockers).toEqual([]);
    expect(tested.data.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(tested.data.observed).toMatchObject({ tenantId: "tenant-cli", accountId: "principal-cli" });
    expect(JSON.stringify(tested)).not.toContain("initial-secret-value");
    expect(probeCalls.every((call) => call.startsWith("GET "))).toBe(true);

    const rotatedSecretFile = join(dir, "rotated-secret.txt");
    await writeFile(rotatedSecretFile, "rotated-secret-value\n", "utf8");
    clearLogs();
    expect(await main(["workspace-connection", "rotate", "conn-agent-cli", "--secret-file", rotatedSecretFile, "--db", db, "--json"])).toBe(0);
    const rotated = lastJson<{ data: { record: { secretVersion: number; revision: number; rotatedAt: string } } }>();
    expect(rotated.data.record.secretVersion).toBe(2);
    expect(rotated.data.record.rotatedAt).toBeTruthy();
    expect(JSON.stringify(rotated)).not.toContain("rotated-secret-value");

    const updatePath = join(dir, "update.json");
    await writeFile(updatePath, JSON.stringify({ description: "Updated test server", scopes: ["agents:read"] }), "utf8");
    clearLogs();
    expect(await main(["workspace-connection", "update", "conn-agent-cli", updatePath, "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { record: { description: string; revision: number } } }>().data.record).toMatchObject({
      description: "Updated test server",
      revision: 3,
    });

    const reauthPath = join(dir, "reauthorize.json");
    await writeFile(reauthPath, JSON.stringify({ scopes: ["agents:read"], expiresAt: "2027-01-01T00:00:00.000Z" }), "utf8");
    const reauthSecretFile = join(dir, "reauth-secret.txt");
    await writeFile(reauthSecretFile, "reauth-secret-value", "utf8");
    clearLogs();
    expect(await main(["workspace-connection", "reauthorize", "conn-agent-cli", reauthPath, "--secret-file", reauthSecretFile, "--db", db, "--json"])).toBe(0);
    const reauthorized = lastJson<{ data: { record: { secretVersion: number; expiresAt: string; revision: number } } }>();
    expect(reauthorized.data.record.secretVersion).toBe(3);
    expect(reauthorized.data.record.expiresAt).toBe("2027-01-01T00:00:00.000Z");
    expect(JSON.stringify(reauthorized)).not.toContain("reauth-secret-value");

    clearLogs();
    expect(await main(["workspace-connection", "show", "conn-agent-cli", "--db", db, "--json"])).toBe(0);
    const shown = lastJson<{ data: { connection: Record<string, unknown> } }>();
    expect(shown.data.connection).toMatchObject({ id: "conn-agent-cli", status: "active", secretVersion: 3 });
    expect(JSON.stringify(shown)).not.toContain("reauth-secret-value");

    clearLogs();
    expect(await main(["workspace-connection", "revoke", "conn-agent-cli", "--reason", "test finished", "--db", db, "--json"])).toBe(0);
    const revoked = lastJson<{ data: { record: { status: string; hasSecret: boolean; maskedSecret: null } } }>();
    expect(revoked.data.record).toMatchObject({ status: "revoked", hasSecret: false, maskedSecret: null });
    expect(await main(["workspace-connection", "list", "--all", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { connections: Array<{ status: string }> } }>().data.connections[0]!.status).toBe("revoked");

    clearLogs();
    expect(await main(["workspace-connection", "audit", "conn-agent-cli", "--db", db, "--json"])).toBe(0);
    const audit = lastJson<{ data: { events: Array<{ action: string; actor: string; detail?: Record<string, unknown> }> } }>();
    expect(audit.data.events.map((event) => event.action)).toEqual(expect.arrayContaining([
      "created",
      "tested",
      "secret_rotated",
      "updated",
      "reauthorized",
      "revoked",
    ]));
    expect(JSON.stringify(audit)).not.toContain("secret-value");

    clearLogs();
    expect(await main(["workspace-connection", "delete", "conn-agent-cli", "--db", db, "--json"])).toBe(0);
    expect(lastJson<{ data: { deleted: boolean } }>().data.deleted).toBe(true);
    await expect(main(["workspace-connection", "show", "conn-agent-cli", "--db", db, "--json"])).rejects.toThrow(/not found/i);
  });
});
