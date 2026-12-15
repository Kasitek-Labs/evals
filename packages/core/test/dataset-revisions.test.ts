import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import {
  DatasetImportError,
  datasetRowsDigest,
  previewDatasetImport,
  publishDatasetRevision,
} from "../src/datasets.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

process.env.EVALS_SECRETS_KEY ??= "test-vault-key";

const JSONL_V1 = [
  JSON.stringify({ id: "q1", input: { content: "How long is the warranty?" }, expected: [{ kind: "text", contains: ["warranty"] }] }),
  JSON.stringify({ id: "q2", input: { content: "Refund policy?" }, expected: [{ kind: "tool_calls", mustCall: ["refund_lookup"] }] }),
].join("\n") + "\n";

describe("EVL-05 versioned datasets", () => {
  it("previews CSV and JSON fixtures into stable typed rows", () => {
    const csv = [
      "id,content,expected_contains,supersedes",
      'csv-1,"Does it, really, cover repairs?","warranty;years",',
      "csv-2,Shipping times?,shipping,",
    ].join("\n");
    const csvPreview = previewDatasetImport({ content: csv, format: "csv" });
    expect(csvPreview.valid).toBe(true);
    expect(csvPreview.rows).toHaveLength(2);
    expect(csvPreview.rows[0]).toMatchObject({
      id: "csv-1",
      input: { content: "Does it, really, cover repairs?" },
      expected: [{ kind: "text", contains: ["warranty", "years"] }],
    });
    expect(csvPreview.rowIds).toEqual(["csv-1", "csv-2"]);

    const jsonPreview = previewDatasetImport({
      content: JSON.stringify([{ id: "j1", content: "hello" }]),
      format: "json",
    });
    expect(jsonPreview.valid).toBe(true);
    expect(jsonPreview.rows[0]?.input).toEqual({ content: "hello" });
  });

  it("reports invalid rows by field and row without echoing values", () => {
    const secretNeedle = "supersecret-needle-value";
    const preview = previewDatasetImport({
      format: "jsonl",
      content: [
        JSON.stringify({ input: { content: secretNeedle } }),
        JSON.stringify({ id: "dup", input: { content: "one" } }),
        JSON.stringify({ id: "dup", input: { content: "two" } }),
        JSON.stringify({ id: "no-input-row" }),
        JSON.stringify({ id: "bad-expected", input: { content: "x" }, expected: [{ kind: "telepathy" }] }),
      ].join("\n"),
    });
    expect(preview.valid).toBe(false);
    expect(preview.rows).toEqual([]);
    const codes = preview.diagnostics.map((d) => `${d.row}:${d.field}:${d.code}`);
    expect(codes).toContain("1:id:MISSING_ID");
    expect(codes).toContain("3:id:DUPLICATE_ID");
    expect(codes).toContain("4:input:MISSING_INPUT");
    expect(codes).toContain("5:expected[0].kind:INVALID_EXPECTED");
    expect(JSON.stringify(preview.diagnostics)).not.toContain(secretNeedle);
  });

  it("digests equivalent imports identically regardless of key and row order", () => {
    const a = previewDatasetImport({ format: "jsonl", content: JSONL_V1 });
    const reordered = previewDatasetImport({
      format: "jsonl",
      content: [
        JSON.stringify({ expected: [{ contains: ["warranty"], kind: "text" }], input: { content: "How long is the warranty?" }, id: "q1" }),
        JSON.stringify({ id: "q2", expected: [{ mustCall: ["refund_lookup"], kind: "tool_calls" }], input: { content: "Refund policy?" } }),
      ].join("\n"),
    });
    expect(a.valid && reordered.valid).toBe(true);
    expect(reordered.digest).toBe(a.digest);
    expect(datasetRowsDigest(a.rows)).toBe(a.digest);
  });

  it("publishes immutable revisions and records superseded rows without altering prior artifacts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-dataset-rev-"));
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    const artifacts = new LocalArtifactStore(join(dir, "results"));
    try {
      await store.init();
      const v1 = await publishDatasetRevision(store, artifacts, {
        name: "FAQ questions",
        version: "1",
        format: "jsonl",
        content: JSONL_V1,
        now: "2026-01-01T00:00:00.000Z",
      });
      expect(v1.rowIds).toEqual(["q1", "q2"]);
      expect(v1.digest).toBeTruthy();
      const v1Key = v1.artifactUri.replace(/^local:/, "");
      const v1Bytes = await artifacts.get(v1Key);

      const v2Content = [
        JSON.stringify({ id: "q2", input: { content: "Refund policy for software?" }, expected: [{ kind: "tool_calls", mustCall: ["refund_lookup"] }] }),
        JSON.stringify({ id: "q3", input: { content: "How long is the hardware warranty?" }, supersedes: "q1", expected: [{ kind: "text", contains: ["warranty"] }] }),
      ].join("\n") + "\n";
      const v2 = await publishDatasetRevision(store, artifacts, {
        name: "FAQ questions",
        version: "2",
        format: "jsonl",
        content: v2Content,
        now: "2026-01-02T00:00:00.000Z",
      });
      expect(v2.supersededRowIds).toEqual(["q1"]);
      expect(v2.digest).not.toBe(v1.digest);

      // Earlier revision is untouched: same record fields and artifact bytes.
      const listed = await store.listDatasets();
      const storedV1 = listed.find((record) => record.id === v1.id);
      expect(storedV1?.digest).toBe(v1.digest);
      expect(storedV1?.rowIds).toEqual(["q1", "q2"]);
      expect(await artifacts.get(v1Key)).toEqual(v1Bytes);
      expect(Buffer.from(await artifacts.get(v1Key)).toString("utf8")).toBe(JSONL_V1);

      // Idempotent re-publish of the same revision content.
      const again = await publishDatasetRevision(store, artifacts, {
        name: "FAQ questions",
        version: "2",
        format: "jsonl",
        content: v2Content,
      });
      expect(again.id).toBe(v2.id);
      expect(again.digest).toBe(v2.digest);
    } finally {
      store.close();
    }
  });

  it("leaves no artifact or record behind when a publish fails validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-dataset-fail-"));
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    const artifacts = new LocalArtifactStore(join(dir, "results"));
    try {
      await store.init();
      await publishDatasetRevision(store, artifacts, {
        name: "FAQ questions",
        version: "1",
        format: "jsonl",
        content: JSONL_V1,
      });
      const before = await store.listDatasets();
      const error = await publishDatasetRevision(store, artifacts, {
        name: "FAQ questions",
        version: "2",
        format: "jsonl",
        content: JSON.stringify({ input: { content: "missing id" } }) + "\n",
      }).catch((caught) => caught as DatasetImportError);
      expect(error).toBeInstanceOf(DatasetImportError);
      expect(error.diagnostics).toContainEqual(expect.objectContaining({ code: "MISSING_ID", field: "id" }));
      expect(await store.listDatasets()).toHaveLength(before.length);
      expect(await artifacts.list("datasets/faq-questions")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("rejects supersedes references unknown to both revisions when previous rows are known", () => {
    const preview = previewDatasetImport({
      format: "jsonl",
      content: JSON.stringify({ id: "q9", input: { content: "x" }, supersedes: "ghost-row" }) + "\n",
      previousRowIds: ["q1", "q2"],
    });
    expect(preview.valid).toBe(false);
    expect(preview.diagnostics).toContainEqual(
      expect.objectContaining({ field: "supersedes", code: "UNKNOWN_SUPERSEDES" }),
    );
  });
});
