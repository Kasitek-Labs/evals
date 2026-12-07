import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type {
  EnvironmentHandle,
  EnvironmentOutcome,
  EnvironmentPrepareContext,
  EnvironmentProvider,
  JsonObject,
  JsonValue,
  SideEffect,
} from "@kasitek/evals-contracts";

interface TempDirSeed {
  files?: Record<string, string>;
  directories?: string[];
}

function seedOf(seed: JsonObject | undefined): TempDirSeed {
  return (seed ?? {}) as TempDirSeed;
}

async function walk(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path, base)));
    else if (entry.isFile()) out.push(relative(base, path).replaceAll("\\", "/"));
  }
  return out.sort();
}

export class TempDirEnvironmentProvider implements EnvironmentProvider {
  readonly kind = "temp-dir" as const;

  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    const root = await mkdtemp(join(tmpdir(), "kasitek-evals-"));
    const seed = seedOf(context.environment.seed);
    for (const directory of seed.directories ?? []) {
      await mkdir(join(root, directory), { recursive: true });
    }
    for (const [file, content] of Object.entries(seed.files ?? {})) {
      const path = join(root, file);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, content, "utf8");
    }
    const sideEffects: SideEffect[] = [];
    return {
      id: `temp:${context.taskId}:${context.trial}`,
      provider: this.kind,
      cwd: root,
      env: {},
      async snapshot(): Promise<EnvironmentOutcome> {
        const files: JsonObject = {};
        for (const file of await walk(root)) {
          const bytes = await readFile(join(root, file), "utf8").catch(() => "");
          files[file] = bytes;
          sideEffects.push({ kind: "file", target: file, path: file, result: bytes.length });
        }
        return { state: { files }, sideEffects };
      },
      async teardown(): Promise<void> {
        await rm(root, { recursive: true, force: true });
      },
    };
  }
}
