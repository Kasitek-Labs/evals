import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parseEvalCase } from "../src/eval-store.js";

const root = new URL("../datasets/", import.meta.url).pathname;

test("regression fixtures validate as importable datasets", async () => {
  const files = (await readdir(root)).filter((file) => file.endsWith(".json")).sort();
  assert.deepEqual(files, [
    "customer-service-grounding.json",
    "delegation-growth-inbox.json",
    "research-web-search.json",
  ]);
  const names = new Set<string>();
  const keys = new Set<string>();
  const graderTypes = new Set<string>();
  let multiTurn = 0;
  for (const file of files) {
    const suite = JSON.parse(await readFile(join(root, file), "utf8")) as {
      name?: unknown;
      product?: unknown;
      cases?: unknown;
    };
    assert.equal(typeof suite.name, "string");
    assert.equal(["agents", "growth", "agency"].includes(String(suite.product)), true);
    names.add(String(suite.name));
    assert.ok(Array.isArray(suite.cases) && suite.cases.length > 0);
    for (const raw of suite.cases as unknown[]) {
      const parsed = parseEvalCase(raw);
      assert.equal(keys.has(parsed.key), false, `duplicate fixture key ${parsed.key}`);
      keys.add(parsed.key);
      if (parsed.turns.length > 1) multiTurn += 1;
      for (const grader of parsed.graders ?? []) graderTypes.add(grader.type);
    }
  }
  assert.equal(names.size, 3);
  assert.equal(multiTurn > 0, true);
  for (const type of ["web_source_cited", "artifact_created", "child_delegated", "no_failed_tools", "judge"]) {
    assert.equal(graderTypes.has(type), true, `missing fixture grader ${type}`);
  }
});
