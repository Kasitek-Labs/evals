import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  classifyRegistryLookup,
  parseChangelogEntry,
  publishRelease,
  sha512Integrity,
  tarballName,
  validateRelease,
} from "./release-lib.mjs";
import { evaluateCiEvidence } from "./check-release-ci.mjs";

async function fixture({ packages, changelog = "# Changelog\n\n## [1.2.3] - 2026-12-26\n\n### Added\n- Example.\n", inventory } = {}) {
  const root = await mkdtemp(join(tmpdir(), "evals-release-test-"));
  const list = packages ?? {
    "contracts": { name: "@kasitek/evals-contracts", version: "1.2.3" },
    "core": {
      name: "@kasitek/evals-core",
      version: "1.2.3",
      dependencies: { "@kasitek/evals-contracts": "workspace:*" },
    },
    "host": {
      name: "@kasitek/evals-host",
      version: "1.2.3",
      dependencies: { "@kasitek/evals-contracts": "workspace:*", "@kasitek/evals-core": "workspace:*" },
    },
  };
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "CHANGELOG.md"), changelog);
  await writeFile(
    join(root, "scripts", "release-packages.json"),
    JSON.stringify({ packages: inventory ?? Object.keys(list).map((name) => `packages/${name}`) }),
  );
  for (const [dir, manifest] of Object.entries(list)) {
    await mkdir(join(root, "packages", dir), { recursive: true });
    await writeFile(join(root, "packages", dir, "package.json"), JSON.stringify(manifest));
  }
  return root;
}

test("release validation accepts aligned inventory, tag, dependencies, and dated changelog entry", async () => {
  const root = await fixture();
  try {
    const result = await validateRelease({ root, tag: "v1.2.3" });
    assert.equal(result.version, "1.2.3");
    assert.equal(result.changelogEntry.date, "2026-12-26");
    assert.deepEqual(result.packages.map((pkg) => pkg.name), [
      "@kasitek/evals-contracts",
      "@kasitek/evals-core",
      "@kasitek/evals-host",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release validation rejects an omitted public workspace package", async () => {
  const root = await fixture({ inventory: ["packages/contracts", "packages/core"] });
  try {
    await assert.rejects(
      () => validateRelease({ root, tag: "v1.2.3" }),
      /public workspace package\(s\) missing.*packages\/host.*@kasitek\/evals-host/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("release validation rejects tag mismatches, version mismatches, and bad dependency order", async () => {
  const mismatchTag = await fixture();
  try {
    await assert.rejects(
      () => validateRelease({ root: mismatchTag, tag: "v1.2.4" }),
      /release tag v1\.2\.4 does not match aligned package version 1\.2\.3/,
    );
  } finally {
    await rm(mismatchTag, { recursive: true, force: true });
  }

  const mismatchVersion = await fixture({
    packages: {
      contracts: { name: "@kasitek/evals-contracts", version: "1.2.3" },
      core: {
        name: "@kasitek/evals-core",
        version: "1.2.4",
        dependencies: { "@kasitek/evals-contracts": "workspace:*" },
      },
    },
  });
  try {
    await assert.rejects(
      () => validateRelease({ root: mismatchVersion, tag: "v1.2.3" }),
      /versions are not aligned/,
    );
  } finally {
    await rm(mismatchVersion, { recursive: true, force: true });
  }

  const badOrder = await fixture({
    packages: {
      core: {
        name: "@kasitek/evals-core",
        version: "1.2.3",
        dependencies: { "@kasitek/evals-contracts": "workspace:*" },
      },
      contracts: { name: "@kasitek/evals-contracts", version: "1.2.3" },
    },
  });
  try {
    await assert.rejects(
      () => validateRelease({ root: badOrder, tag: "v1.2.3" }),
      /must be packaged after its dependency @kasitek\/evals-contracts/,
    );
  } finally {
    await rm(badOrder, { recursive: true, force: true });
  }
});

test("release validation rejects unresolved workspace dependencies and non-workspace internal references", async () => {
  const unresolved = await fixture({
    packages: {
      contracts: { name: "@kasitek/evals-contracts", version: "1.2.3" },
      core: {
        name: "@kasitek/evals-core",
        version: "1.2.3",
        dependencies: { "@kasitek/evals-missing": "workspace:*" },
      },
    },
  });
  try {
    await assert.rejects(
      () => validateRelease({ root: unresolved, tag: "v1.2.3" }),
      /unresolved workspace reference/,
    );
  } finally {
    await rm(unresolved, { recursive: true, force: true });
  }

  const literal = await fixture({
    packages: {
      contracts: { name: "@kasitek/evals-contracts", version: "1.2.3" },
      core: {
        name: "@kasitek/evals-core",
        version: "1.2.3",
        dependencies: { "@kasitek/evals-contracts": "1.2.3" },
      },
    },
  });
  try {
    await assert.rejects(
      () => validateRelease({ root: literal, tag: "v1.2.3" }),
      /must use workspace:\*/,
    );
  } finally {
    await rm(literal, { recursive: true, force: true });
  }
});

test("release validation rejects missing, duplicate, invalid, or empty changelog entries", async () => {
  const missing = await fixture({ changelog: "# Changelog\n\n## [1.2.2] - 2026-12-25\n\n- Old.\n" });
  try {
    await assert.rejects(
      () => validateRelease({ root: missing, tag: "v1.2.3" }),
      /missing a dated entry for 1\.2\.3/,
    );
  } finally {
    await rm(missing, { recursive: true, force: true });
  }

  assert.throws(
    () => parseChangelogEntry("## [1.2.3] - 2026-02-30\n\n- Bad date.\n", "1.2.3"),
    /invalid calendar date/,
  );
  assert.throws(
    () => parseChangelogEntry("## [1.2.3] - 2026-12-26\n\n## [1.2.2] - 2026-12-25\n", "1.2.3"),
    /has no release notes/,
  );
  assert.throws(
    () =>
      parseChangelogEntry(
        "## [1.2.3] - 2026-12-26\n\n- One.\n\n## [1.2.3] - 2026-12-27\n\n- Two.\n",
        "1.2.3",
      ),
    /more than one dated entry/,
  );
});

test("current repository release data validates for its package version", async () => {
  const result = await validateRelease({ tag: "v0.2.0" });
  assert.equal(result.version, "0.2.0");
  assert.ok(result.packages.some((pkg) => pkg.name === "@kasitek/evals-host"));
  assert.ok(result.changelogEntry.date);
});

test("registry lookup classification requires matching metadata and dist.integrity", () => {
  const expected = { name: "@kasitek/evals-contracts", version: "1.2.3", integrity: "sha512-match" };
  const metadata = (overrides = {}) =>
    JSON.stringify({
      name: expected.name,
      version: expected.version,
      "dist.integrity": expected.integrity,
      ...overrides,
    });
  assert.equal(
    classifyRegistryLookup({ status: 0, stdout: `${metadata()}\n` }, expected),
    "already-published",
  );
  assert.equal(
    classifyRegistryLookup(
      {
        status: 0,
        stdout: JSON.stringify({
          name: expected.name,
          version: expected.version,
          dist: { integrity: expected.integrity },
        }),
      },
      expected,
    ),
    "already-published",
  );
  assert.equal(
    classifyRegistryLookup({ status: 1, stdout: "", stderr: "npm error code E404\n404 Not Found" }, expected),
    "not-found",
  );
  assert.equal(
    classifyRegistryLookup({ status: 1, stdout: "", stderr: "npm error code EAI_AGAIN" }, expected),
    "registry-error",
  );
  assert.equal(classifyRegistryLookup({ error: new Error("network down") }, expected), "registry-error");
  assert.equal(
    classifyRegistryLookup({ status: 0, stdout: metadata({ version: "1.2.2" }) }, expected),
    "version-mismatch",
  );
  assert.equal(
    classifyRegistryLookup({ status: 0, stdout: metadata({ name: "@kasitek/other" }) }, expected),
    "name-mismatch",
  );
  assert.equal(
    classifyRegistryLookup(
      { status: 0, stdout: JSON.stringify({ name: expected.name, version: expected.version }) },
      expected,
    ),
    "missing-integrity",
  );
  assert.equal(
    classifyRegistryLookup({ status: 0, stdout: metadata({ "dist.integrity": "sha512-other" }) }, expected),
    "integrity-mismatch",
  );
  assert.equal(classifyRegistryLookup({ status: 0, stdout: "not json" }, expected), "malformed-lookup");
  assert.equal(classifyRegistryLookup({ status: 0, stdout: "" }, expected), "malformed-lookup");
});

async function packedReleaseFixture() {
  const root = await fixture({
    packages: {
      contracts: { name: "@kasitek/evals-contracts", version: "1.2.3" },
    },
  });
  const artifactDir = join(root, "release-artifacts");
  await mkdir(artifactDir, { recursive: true });
  const manifest = { name: "@kasitek/evals-contracts", version: "1.2.3" };
  const staging = await mkdtemp(join(tmpdir(), "evals-release-pack-"));
  try {
    await mkdir(join(staging, "package"), { recursive: true });
    await writeFile(join(staging, "package", "package.json"), JSON.stringify(manifest));
    const tarball = tarballName(manifest.name, manifest.version);
    const tarballPath = join(artifactDir, tarball);
    execFileSync("tar", ["-czf", tarballPath, "-C", staging, "package/package.json"]);
    const data = await readFile(tarballPath);
    const sha256 = createHash("sha256").update(data).digest("hex");
    const integrity = await sha512Integrity(tarballPath);
    await writeFile(join(artifactDir, "SHA256SUMS.txt"), `${sha256}  ${tarball}\n`);
    return { root, artifactDir, manifest, tarball, tarballPath, integrity };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function fakeRunner(responses) {
  const calls = [];
  let viewIndex = 0;
  let publishIndex = 0;
  const runner = (command, args, options) => {
    calls.push({ command, args, options });
    const pick = (name, index) => {
      const list = name === "view" ? responses.views : responses.publishes;
      if (Array.isArray(list)) return list[Math.min(index, list.length - 1)] ?? { status: 0 };
      return (name === "view" ? responses.view : responses.publish) ?? { status: 0 };
    };
    if (args[0] === "view") return pick("view", viewIndex++);
    if (args[0] === "publish") return pick("publish", publishIndex++);
    throw new Error(`unexpected npm args: ${args.join(" ")}`);
  };
  return { runner, calls };
}

test("publishRelease skips only when npm metadata and packed tarball SHA512 match", async () => {
  const release = await packedReleaseFixture();
  try {
    const { runner, calls } = fakeRunner({
      views: [{
        status: 0,
        stdout: `${JSON.stringify({
          name: release.manifest.name,
          version: release.manifest.version,
          "dist.integrity": release.integrity,
        })}\n`,
      }],
    });
    const result = await publishRelease({
      root: release.root,
      dir: release.artifactDir,
      tag: "v1.2.3",
      runner,
    });
    assert.equal(result.results[0].action, "skipped-already-published");
    assert.equal(calls.filter((call) => call.args[0] === "publish").length, 0);
    assert.deepEqual(calls[0].args.slice(0, 3), [
      "view",
      "@kasitek/evals-contracts@1.2.3",
      "name",
    ]);
    assert.ok(calls[0].args.includes("dist.integrity"));
  } finally {
    await rm(release.root, { recursive: true, force: true });
  }
});

test("publishRelease rejects mismatched, missing, malformed, or wrong-identity metadata", async () => {
  const release = await packedReleaseFixture();
  const { manifest, integrity } = release;
  try {
    const cases = [
      {
        label: /does not match packed tarball SHA512/,
        view: {
          status: 0,
          stdout: JSON.stringify({ ...manifest, "dist.integrity": "sha512-different" }),
        },
      },
      {
        label: /missing dist\.integrity/,
        view: { status: 0, stdout: JSON.stringify(manifest) },
      },
      {
        label: /malformed metadata/,
        view: { status: 0, stdout: "not json" },
      },
      {
        label: /unexpected package name/,
        view: {
          status: 0,
          stdout: JSON.stringify({
            name: "@kasitek/other-evals",
            version: manifest.version,
            "dist.integrity": integrity,
          }),
        },
      },
      {
        label: /unexpected version/,
        view: {
          status: 0,
          stdout: JSON.stringify({
            name: manifest.name,
            version: "9.9.9",
            "dist.integrity": integrity,
          }),
        },
      },
    ];
    for (const testCase of cases) {
      const { runner, calls } = fakeRunner({ views: [testCase.view] });
      await assert.rejects(
        () => publishRelease({
          root: release.root,
          dir: release.artifactDir,
          tag: "v1.2.3",
          runner,
        }),
        testCase.label,
      );
      assert.equal(calls.filter((call) => call.args[0] === "publish").length, 0);
    }
  } finally {
    await rm(release.root, { recursive: true, force: true });
  }
});

test("publishRelease fails on npm auth and network errors without publishing", async () => {
  const release = await packedReleaseFixture();
  try {
    for (const stderr of [
      "npm error code E401\nnpm error 401 Unauthorized",
      "npm error code EAI_AGAIN\nnpm error network request failed",
    ]) {
      const { runner, calls } = fakeRunner({ views: [{ status: 1, stdout: "", stderr }] });
      await assert.rejects(
        () => publishRelease({
          root: release.root,
          dir: release.artifactDir,
          tag: "v1.2.3",
          runner,
        }),
        /npm registry lookup failed[\s\S]*(?:E401|EAI_AGAIN)/,
      );
      assert.equal(calls.filter((call) => call.args[0] === "publish").length, 0);
    }
  } finally {
    await rm(release.root, { recursive: true, force: true });
  }
});

test("publishRelease publishes the exact verified tarball after a confirmed E404", async () => {
  const release = await packedReleaseFixture();
  try {
    const { runner, calls } = fakeRunner({
      views: [{ status: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found" }],
      publish: { status: 0, stdout: "", stderr: "" },
    });
    const result = await publishRelease({
      root: release.root,
      dir: release.artifactDir,
      tag: "v1.2.3",
      runner,
    });
    assert.equal(result.results[0].action, "published");
    const publishes = calls.filter((call) => call.args[0] === "publish");
    assert.equal(publishes.length, 1);
    assert.deepEqual(publishes[0].args, [
      "publish",
      release.tarballPath,
      "--access",
      "public",
      "--provenance",
    ]);
    assert.deepEqual(calls[0].args.slice(0, 3), [
      "view",
      "@kasitek/evals-contracts@1.2.3",
      "name",
    ]);
  } finally {
    await rm(release.root, { recursive: true, force: true });
  }
});

test("CI evidence requires a successful exact-commit run with required jobs", () => {
  const run = { id: 7, status: "completed", conclusion: "success", created_at: "2026-12-26T00:00:00Z" };
  const jobs = [
    { name: "verify", conclusion: "success" },
    { name: "integration", conclusion: "success" },
    { name: "compose", conclusion: "success" },
  ];
  assert.equal(evaluateCiEvidence([run], { 7: jobs }).state, "success");
  assert.equal(
    evaluateCiEvidence([run], { 7: jobs.filter((job) => job.name !== "compose") }).state,
    "failed",
  );
  assert.equal(
    evaluateCiEvidence([{ id: 8, status: "in_progress", conclusion: null }], {}).state,
    "pending",
  );
  assert.equal(evaluateCiEvidence([], {}).state, "missing");
});


test("newer failed or pending CI blocks an older successful run", () => {
  const passed = { id: 1, created_at: "2026-12-26T00:00:00Z", status: "completed", conclusion: "success" };
  const jobs = ["verify", "integration", "compose"].map(name => ({ name, conclusion: "success" }));
  const newer = { id: 2, created_at: "2026-12-26T01:00:00Z", status: "completed", conclusion: "failure" };
  assert.equal(evaluateCiEvidence([passed, newer], { 1: jobs }).state, "failed");
  assert.equal(evaluateCiEvidence([passed, { ...newer, status: "in_progress", conclusion: null }], { 1: jobs }).state, "pending");
});
