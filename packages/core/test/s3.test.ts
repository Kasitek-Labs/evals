import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { S3Client } from "@aws-sdk/client-s3";
import { S3ArtifactStore } from "../src/artifacts/s3.js";

function fakeClient() {
  const objects = new Map<string, Buffer>();
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = command.constructor.name;
      const key = String(command.input.Key ?? "");
      if (name === "PutObjectCommand") {
        objects.set(key, Buffer.from(command.input.Body as Uint8Array));
        return {};
      }
      if (name === "GetObjectCommand") {
        const value = objects.get(key);
        if (!value) throw new Error("not found");
        return { Body: { transformToByteArray: async () => new Uint8Array(value) } };
      }
      if (name === "DeleteObjectCommand") {
        objects.delete(key);
        return {};
      }
      if (name === "ListObjectsV2Command") {
        const prefix = String(command.input.Prefix ?? "");
        return {
          Contents: [...objects.keys()].filter((item) => item.startsWith(prefix)).map((item) => ({ Key: item })),
          IsTruncated: false,
        };
      }
      throw new Error(`unexpected command ${name}`);
    },
  } as unknown as S3Client;
  return { client, objects };
}

describe("S3ArtifactStore", () => {
  it("puts, gets, lists, and removes prefixed objects", async () => {
    const { client, objects } = fakeClient();
    const store = new S3ArtifactStore({
      bucket: "evals-test",
      prefix: "tenant-a",
      client,
    });
    const bytes = Buffer.from("hello");
    const stored = await store.put("runs/run-1/manifest.json", bytes);
    expect(stored.key).toBe("runs/run-1/manifest.json");
    expect(stored.uri).toBe("s3://evals-test/tenant-a/runs/run-1/manifest.json");
    expect(stored.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(objects.has("tenant-a/runs/run-1/manifest.json")).toBe(true);

    await store.put("runs/run-1/summary.json", "{}");
    await store.put("runs/run-2/summary.json", "{}");
    expect(await store.list("runs/run-1")).toEqual([
      "runs/run-1/manifest.json",
      "runs/run-1/summary.json",
    ]);
    expect(Buffer.from(await store.get("runs/run-1/manifest.json")).toString()).toBe("hello");

    await store.remove("runs/run-1/manifest.json");
    expect(await store.list("runs/run-1")).toEqual(["runs/run-1/summary.json"]);
  });

  it("rejects traversal and requires a bucket", () => {
    expect(() => new S3ArtifactStore({ bucket: "" })).toThrow(/EVALS_S3_BUCKET/);
    const { client } = fakeClient();
    const store = new S3ArtifactStore({ bucket: "b", client });
    expect(() => store.uri("../escape")).toThrow(/invalid artifact key/);
  });
});
