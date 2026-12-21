import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const logs: string[] = [];
vi.spyOn(console, "log").mockImplementation((...args) => { logs.push(args.join(" ")); });

const dirs: string[] = [];
const previous = {
  publicUrl: process.env.EVALS_PUBLIC_URL,
};

afterEach(async () => {
  logs.length = 0;
  if (previous.publicUrl === undefined) delete process.env.EVALS_PUBLIC_URL;
  else process.env.EVALS_PUBLIC_URL = previous.publicUrl;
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
});
