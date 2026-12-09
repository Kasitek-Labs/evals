import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../src/artifacts/local.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function storeFor(): Promise<LocalArtifactStore> {
  const dir = await mkdtemp(join(tmpdir(), "evals-artifacts-"));
  dirs.push(dir);
  return new LocalArtifactStore(join(dir, "results"));
}

describe("LocalArtifactStore", () => {
  it("puts, reads, lists, and removes blobs", async () => {
    const store = await storeFor();
    const bytes = Buffer.from("hello");
    const stored = await store.put("runs/run-1/manifest.json", bytes);
    expect(stored.key).toBe("runs/run-1/manifest.json");
    expect(stored.uri).toBe("local:runs/run-1/manifest.json");
    expect(stored.size).toBe(5);
    expect(stored.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(Buffer.from(await store.get(stored.key)).toString()).toBe("hello");

    await store.put("runs/run-1/summary.json", "{}");
    await store.put("runs/run-2/summary.json", "{}");
    expect(await store.list("runs/run-1")).toEqual([
      "runs/run-1/manifest.json",
      "runs/run-1/summary.json",
    ]);
    expect(await store.list()).toHaveLength(3);

    await store.remove(stored.key);
    expect(await store.list("runs/run-1")).toEqual(["runs/run-1/summary.json"]);
  });

  it("normalizes leading slashes and rejects traversal", async () => {
    const store = await storeFor();
    const stored = await store.put("/runs/run-1/a.txt", "a");
    expect(stored.key).toBe("runs/run-1/a.txt");
    await expect(store.put("../escape.txt", "x")).rejects.toThrow(/invalid artifact key/);
    await expect(store.get("../../etc/passwd")).rejects.toThrow(/invalid artifact key/);
  });
});
