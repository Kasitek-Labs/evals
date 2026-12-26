#!/usr/bin/env node
import { resolve } from "node:path";
import {
  packRelease,
  publishRelease,
  rootDefault,
  validateRelease,
  verifyPackedArtifacts,
} from "./release-lib.mjs";

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { root: rootDefault };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--root") options.root = resolve(rest[++index]);
    else if (arg === "--tag") options.tag = rest[++index];
    else if (arg === "--out" || arg === "--dir") options.outDir = rest[++index];
    else if (arg === "--dry-run") options.dryRun = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command, options };
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const { root, tag, outDir, dryRun } = options;
  if (!command || command === "help" || command === "--help") {
    console.log(
      [
        "Usage: node scripts/release.mjs <validate|pack|verify-packed|publish> [options]",
        "",
        "  validate        Validate inventory, aligned versions, tag, dependencies, and dated changelog entry",
        "  pack            Validate, pack every public package once, verify packed dependencies, write SHA256SUMS",
        "  verify-packed   Verify packed tarballs and checksums (--dir <directory>)",
        "  publish         Publish packed tarballs in dependency order; skips confirmed already-published versions",
        "",
        "Options:",
        "  --root <dir>    Repository root (default: this checkout)",
        "  --tag <tag>     Release tag (default: RELEASE_TAG, tag ref, or v<version>)",
        "  --out <dir>     Output directory for pack",
        "  --dir <dir>     Artifact directory for verify-packed/publish",
        "  --dry-run       Print publish actions without registry reads or writes",
      ].join("\n"),
    );
    return;
  }

  if (command === "validate") {
    const result = await validateRelease({ root, tag });
    console.log(
      JSON.stringify(
        {
          ok: true,
          tag: result.tag,
          version: result.version,
          changelogDate: result.changelogEntry.date,
          packages: result.packages.map(({ dir, name, version, tarball }) => ({
            dir,
            name,
            version,
            tarball,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "pack") {
    const result = await packRelease({ root, tag, outDir });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  if (command === "verify-packed") {
    const { validation, artifactDir } = await verifyPackedArtifacts({ root, dir: outDir, tag });
    console.log(
      JSON.stringify(
        {
          ok: true,
          dir: artifactDir,
          tag: validation.tag,
          version: validation.version,
          packages: validation.packages.map(({ name, version, tarball }) => ({ name, version, tarball })),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "publish") {
    if (!dryRun && (process.env.GITHUB_ACTIONS !== "true" || !process.env.NODE_AUTH_TOKEN)) {
      throw new Error(
        "publishing requires the release workflow (GITHUB_ACTIONS=true and NODE_AUTH_TOKEN); use --dry-run for a local rehearsal",
      );
    }
    const result = await publishRelease({ root, dir: outDir, tag, dryRun });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
