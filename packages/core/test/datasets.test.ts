import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import { registerDataset } from "../src/datasets.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

describe("datasets", () => {
  it("registers immutable, content-addressed dataset versions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-datasets-"));
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    const artifacts = new LocalArtifactStore(join(dir, "results"));
    try {
      await store.init();
      const first = await registerDataset(store, artifacts, {
        name: "FAQ questions",
        version: "1",
        format: "jsonl",
        content: "{\"q\":\"refund\"}\n{\"q\":\"shipping\"}\n",
        now: "2026-01-01T00:00:00.000Z",
      });
      expect(first.id).toBe(`faq-questions@1#${first.contentHash.slice(0, 12)}`);
      expect(first.rowCount).toBe(2);
      expect(first.artifactUri).toMatch(/^local:datasets\/faq-questions\//);
      expect(await artifacts.list(`datasets/faq-questions`)).toHaveLength(1);

      const second = await registerDataset(store, artifacts, {
        name: "FAQ questions",
        version: "1",
        format: "jsonl",
        content: "{\"q\":\"returns\"}\n",
      });
      expect(second.contentHash).not.toBe(first.contentHash);
      expect(await store.listDatasets()).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});
