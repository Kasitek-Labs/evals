import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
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

const liveEndpoint = process.env.EVALS_TEST_S3_ENDPOINT;
const liveBucket = process.env.EVALS_TEST_S3_BUCKET ?? "evals-test";

describe.skipIf(!liveEndpoint)("S3ArtifactStore live", () => {
  it("round-trips artifacts against an S3-compatible endpoint", async () => {
    const config = {
      region: process.env.EVALS_TEST_S3_REGION ?? "us-east-1",
      endpoint: liveEndpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: process.env.EVALS_TEST_S3_ACCESS_KEY_ID ?? "minio",
        secretAccessKey: process.env.EVALS_TEST_S3_SECRET_ACCESS_KEY ?? "minio12345",
      },
    };
    const client = new S3Client(config);
    await client.send(new CreateBucketCommand({ Bucket: liveBucket })).catch((error: { name?: string }) => {
      if (error.name !== "BucketAlreadyOwnedByYou" && error.name !== "BucketAlreadyExists") throw error;
    });
    const store = new S3ArtifactStore({
      bucket: liveBucket,
      region: config.region,
      endpoint: liveEndpoint,
      forcePathStyle: true,
      accessKeyId: config.credentials.accessKeyId,
      secretAccessKey: config.credentials.secretAccessKey,
    });
    const key = `tests/${Date.now()}/artifact.txt`;
    const stored = await store.put(key, "hello s3");
    expect(stored.uri).toContain(`s3://${liveBucket}/`);
    expect(await store.list(`tests`)).toContain(key);
    expect(Buffer.from(await store.get(key)).toString()).toBe("hello s3");
    await store.remove(key);
    expect(await store.list(`tests`)).not.toContain(key);
  });
});
