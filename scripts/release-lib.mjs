import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const rootDefault = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const E404_PATTERN = /\bE404\b|404 Not Found|is not in this registry|is not in the npm registry|No match found for version/i;

export function tarballName(name, version) {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readPackageDirs(root) {
  const packagesDir = join(root, "packages");
  const entries = await readdir(packagesDir, { withFileTypes: true });
  const packages = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = `packages/${entry.name}`;
    const manifestPath = join(root, dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = await readJson(manifestPath);
    packages.push({ dir, manifest });
  }
  return packages.sort((a, b) => a.dir.localeCompare(b.dir));
}

export async function loadReleaseInventory(root = rootDefault) {
  const manifestPath = join(root, "scripts", "release-packages.json");
  const manifest = await readJson(manifestPath);
  if (!Array.isArray(manifest.packages) || manifest.packages.some((value) => typeof value !== "string" || value.length === 0)) {
    throw new Error(`${manifestPath} must contain a "packages" string array`);
  }
  const declared = manifest.packages.map((dir) => dir.replace(/\/+$/, ""));
  const duplicates = [...new Set(declared.filter((dir, index) => declared.indexOf(dir) !== index))];
  if (duplicates.length > 0) {
    throw new Error(`release package inventory lists packages more than once: ${duplicates.join(", ")}`);
  }

  const workspacePackages = await readPackageDirs(root);
  const publicPackages = workspacePackages.filter(({ manifest }) => manifest.private !== true);
  const publicDirs = new Set(publicPackages.map(({ dir }) => dir));
  const declaredSet = new Set(declared);
  const missing = publicPackages.filter(({ dir }) => !declaredSet.has(dir));
  const extra = declared.filter((dir) => !publicDirs.has(dir));
  const errors = [];
  if (missing.length > 0) {
    errors.push(
      `public workspace package(s) missing from scripts/release-packages.json: ${missing
        .map(({ dir, manifest }) => `${dir} (${manifest.name ?? "unnamed"})`)
        .join(", ")}`,
    );
  }
  if (extra.length > 0) {
    errors.push(
      `release package inventory references missing, private, or undeclared package(s): ${extra.join(", ")}`,
    );
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));

  const packages = [];
  for (const dir of declared) {
    const manifest = await readJson(join(root, dir, "package.json"));
    if (typeof manifest.name !== "string" || manifest.name.length === 0) {
      throw new Error(`${dir}/package.json is missing a package name`);
    }
    if (typeof manifest.version !== "string" || !semverPattern.test(manifest.version)) {
      throw new Error(`${dir}/package.json has an invalid version: ${JSON.stringify(manifest.version)}`);
    }
    packages.push({ dir, name: manifest.name, version: manifest.version, manifest });
  }
  return {
    packages,
    publicPackages,
    workspacePackages,
    byName: new Map(packages.map((pkg, index) => [pkg.name, { ...pkg, index }])),
  };
}

export function validateInternalDependencies(inventory) {
  const { packages, workspacePackages, byName } = inventory;
  const workspaceNames = new Set(workspacePackages.map(({ manifest }) => manifest.name));
  const errors = [];
  for (const [index, pkg] of packages.entries()) {
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
      const deps = pkg.manifest[section] ?? {};
      for (const [dep, spec] of Object.entries(deps)) {
        if (typeof spec !== "string") continue;
        const isRuntime = section !== "devDependencies";
        const workspaceProtocol = spec.startsWith("workspace:");
        const internalName = dep.startsWith("@kasitek/evals-");
        if (workspaceProtocol) {
          if (!workspaceNames.has(dep)) {
            errors.push(`${pkg.name} ${section}.${dep} has unresolved workspace reference ${JSON.stringify(spec)}`);
            continue;
          }
          if (!isRuntime) continue;
          const target = byName.get(dep);
          if (!target) {
            errors.push(`${pkg.name} ${section}.${dep} references a workspace package outside the release inventory`);
            continue;
          }
          if (spec !== "workspace:*") {
            errors.push(`${pkg.name} ${section}.${dep} must use workspace:* for packed version alignment (found ${JSON.stringify(spec)})`);
          }
          if (target.index >= index) {
            errors.push(`${pkg.name} must be packaged after its dependency ${dep}; check dependency order in scripts/release-packages.json`);
          }
        } else if (isRuntime && internalName) {
          if (workspaceNames.has(dep) || byName.has(dep)) {
            errors.push(`${pkg.name} ${section}.${dep} must use workspace:* so the packed dependency resolves to the released version (found ${JSON.stringify(spec)})`);
          } else {
            errors.push(`${pkg.name} ${section}.${dep} references unresolved internal package ${dep}`);
          }
        }
      }
    }
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
}

export function parseChangelogEntry(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const headingPattern = /^## \[([^\]]+)\] - (\S+)\s*$/;
  const matches = [];
  let inFence = false;
  for (const [index, line] of lines.entries()) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = headingPattern.exec(line);
    if (match && match[1] === version) matches.push({ index, date: match[2] });
  }
  if (matches.length === 0) {
    throw new Error(`CHANGELOG.md is missing a dated entry for ${version}: expected "## [${version}] - YYYY-MM-DD"`);
  }
  if (matches.length > 1) {
    throw new Error(`CHANGELOG.md has more than one dated entry for ${version}`);
  }
  const { index, date } = matches[0];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`CHANGELOG.md entry for ${version} must use YYYY-MM-DD date format; found ${JSON.stringify(date)}`);
  }
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error(`CHANGELOG.md entry for ${version} has an invalid calendar date: ${date}`);
  }
  let end = lines.length;
  let bodyFence = false;
  for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
    if (/^\s*```/.test(lines[cursor])) {
      bodyFence = !bodyFence;
      continue;
    }
    if (!bodyFence && /^## /.test(lines[cursor])) {
      end = cursor;
      break;
    }
  }
  const body = lines.slice(index + 1, end).join("\n").trim();
  if (body.length === 0) {
    throw new Error(`CHANGELOG.md entry for ${version} (${date}) has no release notes`);
  }
  return { version, date, body };
}

export async function validateRelease({ root = rootDefault, tag } = {}) {
  const inventory = await loadReleaseInventory(root);
  const { packages } = inventory;
  const versions = new Set(packages.map((pkg) => pkg.version));
  if (versions.size !== 1) {
    const detail = packages.map((pkg) => `${pkg.name}@${pkg.version}`).join(", ");
    throw new Error(`public release package versions are not aligned: ${detail}`);
  }
  const version = packages[0].version;
  validateInternalDependencies(inventory);

  const expectedTag = `v${version}`;
  const envTag = process.env.RELEASE_TAG || (process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : "");
  const actualTag = tag || envTag || expectedTag;
  if (actualTag !== expectedTag) {
    throw new Error(`release tag ${actualTag} does not match aligned package version ${version} (expected ${expectedTag})`);
  }

  const changelogPath = join(root, "CHANGELOG.md");
  const changelog = await readFile(changelogPath, "utf8");
  const entry = parseChangelogEntry(changelog, version);

  return {
    tag: actualTag,
    version,
    changelogEntry: { date: entry.date, body: entry.body },
    packages: packages.map((pkg) => ({
      ...pkg,
      tarball: tarballName(pkg.name, pkg.version),
    })),
  };
}

export function expectedPackedDependencies(pkg, version) {
  const expected = {};
  for (const [dep, spec] of Object.entries(pkg.manifest.dependencies ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    expected[dep] = spec === "workspace:*" ? version : spec;
  }
  return expected;
}

function assertObjectEqual(actual, expected, label) {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
    throw new Error(
      `${label} dependency names changed while packing: expected [${expectedKeys.join(", ")}], found [${actualKeys.join(", ")}]`,
    );
  }
  for (const key of expectedKeys) {
    if (actual[key] !== expected[key]) {
      throw new Error(
        `${label} packed dependency ${key} is ${JSON.stringify(actual[key])}; expected ${JSON.stringify(expected[key])}`,
      );
    }
  }
}

export async function sha256File(path) {
  const data = await readFile(path);
  return createHash("sha256").update(data).digest("hex");
}

export async function sha512Integrity(path) {
  const data = await readFile(path);
  return `sha512-${createHash("sha512").update(data).digest("base64")}`;
}

export async function verifyPackedArtifacts({ root = rootDefault, dir, tag, verifyChecksums = true } = {}) {
  if (!dir) throw new Error("--dir is required");
  const validation = await validateRelease({ root, tag });
  const artifactDir = resolve(dir);
  const files = await readdir(artifactDir);
  const expectedNames = new Set(validation.packages.map((pkg) => pkg.tarball));
  const unexpected = files.filter((name) => name.endsWith(".tgz") && !expectedNames.has(name));
  if (unexpected.length > 0) {
    throw new Error(`unexpected release tarball(s) in ${artifactDir}: ${unexpected.join(", ")}`);
  }
  const byName = new Map(validation.packages.map((pkg) => [pkg.name, pkg]));

  for (const pkg of validation.packages) {
    const tarballPath = join(artifactDir, pkg.tarball);
    if (!existsSync(tarballPath)) throw new Error(`missing release tarball ${pkg.tarball}`);
    const packedRaw = execFileSync("tar", ["-xOf", tarballPath, "package/package.json"], { encoding: "utf8" });
    const packed = JSON.parse(packedRaw);
    if (packed.name !== pkg.name || packed.version !== pkg.version) {
      throw new Error(`${pkg.tarball} contains ${packed.name}@${packed.version}; expected ${pkg.name}@${pkg.version}`);
    }
    const packedDeps = packed.dependencies ?? {};
    for (const [dep, value] of Object.entries(packedDeps)) {
      if (typeof value === "string" && value.startsWith("workspace:")) {
        throw new Error(`${pkg.tarball} still declares workspace dependency ${dep}: ${value}`);
      }
      if (dep.startsWith("@kasitek/evals-")) {
        const target = byName.get(dep);
        if (!target) throw new Error(`${pkg.tarball} declares internal dependency ${dep} outside the release inventory`);
        if (value !== target.version) {
          throw new Error(`${pkg.tarball} declares internal dependency ${dep}@${value}; expected ${target.version}`);
        }
      }
    }
    assertObjectEqual(packedDeps, expectedPackedDependencies(pkg, validation.version), `${pkg.name}`);
  }

  if (verifyChecksums) {
    const sumsPath = join(artifactDir, "SHA256SUMS.txt");
    if (!existsSync(sumsPath)) throw new Error(`missing ${sumsPath}`);
    const lines = (await readFile(sumsPath, "utf8")).split(/\r?\n/).filter((line) => line.trim().length > 0);
    const sums = new Map();
    for (const line of lines) {
      const match = /^([0-9a-f]{64})  (\S+)$/.exec(line);
      if (!match) throw new Error(`invalid SHA256SUMS.txt line: ${JSON.stringify(line)}`);
      if (sums.has(match[2])) throw new Error(`duplicate SHA256SUMS.txt entry for ${match[2]}`);
      sums.set(match[2], match[1]);
    }
    if (sums.size !== expectedNames.size || [...expectedNames].some((name) => !sums.has(name))) {
      throw new Error(`SHA256SUMS.txt must list exactly: ${[...expectedNames].sort().join(", ")}`);
    }
    for (const pkg of validation.packages) {
      const actual = await sha256File(join(artifactDir, pkg.tarball));
      if (actual !== sums.get(pkg.tarball)) {
        throw new Error(`checksum mismatch for ${pkg.tarball}: SHA256SUMS.txt has ${sums.get(pkg.tarball)}, file is ${actual}`);
      }
    }
  }

  return { validation, artifactDir };
}

export async function packRelease({ root = rootDefault, tag, outDir, runner = spawnSync } = {}) {
  if (!outDir) throw new Error("--out is required");
  const validation = await validateRelease({ root, tag });
  const artifactDir = resolve(outDir);
  await rm(artifactDir, { recursive: true, force: true });
  await mkdir(artifactDir, { recursive: true });
  await writeFile(join(artifactDir, "RELEASE_NOTES.md"), `## [${validation.version}] - ${validation.changelogEntry.date}\n\n${validation.changelogEntry.body}\n`, "utf8");

  for (const pkg of validation.packages) {
    const packed = runner("pnpm", ["pack", "--pack-destination", artifactDir], {
      cwd: join(root, pkg.dir),
      encoding: "utf8",
      env: process.env,
    });
    if (packed.error) throw packed.error;
    if (packed.status !== 0) {
      throw new Error(`pnpm pack failed for ${pkg.name} (${pkg.dir}):\n${packed.stderr || packed.stdout || ""}`);
    }
    if (!existsSync(join(artifactDir, pkg.tarball))) {
      throw new Error(`pnpm pack for ${pkg.name} did not create ${pkg.tarball}`);
    }
  }

  const sums = [];
  for (const name of [...validation.packages.map((pkg) => pkg.tarball)].sort()) {
    const hash = await sha256File(join(artifactDir, name));
    sums.push(`${hash}  ${name}`);
  }
  await writeFile(join(artifactDir, "SHA256SUMS.txt"), `${sums.join("\n")}\n`, "utf8");
  await verifyPackedArtifacts({ root, dir: artifactDir, tag });

  return {
    tag: validation.tag,
    version: validation.version,
    outDir: artifactDir,
    packages: validation.packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      tarball: pkg.tarball,
      sha256: sums.find((line) => line.endsWith(`  ${pkg.tarball}`)).slice(0, 64),
    })),
  };
}

export function classifyRegistryLookup(result, expected) {
  const expectation = typeof expected === "string" ? { name: null, version: expected, integrity: null } : expected;
  if (result.error) return "registry-error";
  if (result.status === 0) {
    const output = String(result.stdout ?? "").trim();
    if (!output) return "malformed-lookup";
    let metadata;
    try {
      metadata = JSON.parse(output);
    } catch {
      return "malformed-lookup";
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return "malformed-lookup";
    if (typeof metadata.name !== "string" || typeof metadata.version !== "string") return "malformed-lookup";
    if (expectation.name && metadata.name !== expectation.name) return "name-mismatch";
    if (metadata.version !== expectation.version) return "version-mismatch";
    let integrity;
    let present = false;
    if (Object.prototype.hasOwnProperty.call(metadata, "dist.integrity")) {
      present = true;
      integrity = metadata["dist.integrity"];
    } else if (Object.prototype.hasOwnProperty.call(metadata, "dist")) {
      if (!metadata.dist || typeof metadata.dist !== "object" || Array.isArray(metadata.dist)) {
        return "malformed-lookup";
      }
      if (Object.prototype.hasOwnProperty.call(metadata.dist, "integrity")) {
        present = true;
        integrity = metadata.dist.integrity;
      }
    }
    if (!present || integrity === null || integrity === undefined || integrity === "") {
      return "missing-integrity";
    }
    if (typeof integrity !== "string") return "malformed-lookup";
    if (!expectation.integrity || integrity !== expectation.integrity) return "integrity-mismatch";
    return "already-published";
  }
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (E404_PATTERN.test(combined)) {
    return "not-found";
  }
  return "registry-error";
}

export async function publishRelease({ root = rootDefault, dir, tag, dryRun = false, runner = spawnSync } = {}) {
  const { validation, artifactDir } = await verifyPackedArtifacts({ root, dir, tag });
  const results = [];

  for (const pkg of validation.packages) {
    const tarballPath = join(artifactDir, pkg.tarball);
    if (dryRun) {
      results.push({ name: pkg.name, version: pkg.version, tarball: pkg.tarball, action: "would-publish" });
      continue;
    }

    const expectedIntegrity = await sha512Integrity(tarballPath);
    const lookup = runner(
      "npm",
      ["view", `${pkg.name}@${pkg.version}`, "name", "version", "dist.integrity", "--json"],
      {
        encoding: "utf8",
        env: process.env,
      },
    );
    const state = classifyRegistryLookup(lookup, {
      name: pkg.name,
      version: pkg.version,
      integrity: expectedIntegrity,
    });
    if (state === "already-published") {
      results.push({ name: pkg.name, version: pkg.version, tarball: pkg.tarball, action: "skipped-already-published" });
      continue;
    }
    if (state === "version-mismatch") {
      throw new Error(`npm view returned unexpected version for ${pkg.name}@${pkg.version}: ${lookup.stdout}`);
    }
    if (state === "name-mismatch") {
      throw new Error(`npm view returned unexpected package name for ${pkg.name}@${pkg.version}: ${lookup.stdout}`);
    }
    if (state === "missing-integrity") {
      throw new Error(
        `npm view metadata for ${pkg.name}@${pkg.version} is missing dist.integrity; refusing to treat the existing version as the verified tarball.`,
      );
    }
    if (state === "integrity-mismatch") {
      throw new Error(
        `npm dist.integrity for ${pkg.name}@${pkg.version} does not match packed tarball SHA512 ${expectedIntegrity}; refusing to skip publication.`,
      );
    }
    if (state === "malformed-lookup") {
      throw new Error(
        `npm view returned malformed metadata for ${pkg.name}@${pkg.version}; refusing to treat it as published:\n${lookup.stderr || lookup.stdout || ""}`,
      );
    }
    if (state === "registry-error") {
      throw new Error(
        `npm registry lookup failed for ${pkg.name}@${pkg.version}; refusing to treat it as unpublished:\n${lookup.stderr || lookup.stdout || lookup.error?.message || ""}`,
      );
    }

    const published = runner(
      "npm",
      ["publish", tarballPath, "--access", "public", "--provenance"],
      { cwd: root, encoding: "utf8", env: process.env },
    );
    if (published.error) throw published.error;
    if (published.status !== 0) {
      throw new Error(
        `npm publish failed for ${pkg.name}@${pkg.version} from ${pkg.tarball}:\n${published.stderr || published.stdout || ""}`,
      );
    }
    results.push({ name: pkg.name, version: pkg.version, tarball: pkg.tarball, action: "published" });
  }

  return { tag: validation.tag, version: validation.version, dryRun, results };
}
