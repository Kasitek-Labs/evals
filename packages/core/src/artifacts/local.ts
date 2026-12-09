import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ArtifactStore, StoredArtifact } from "./types.js";

function safeKey(key: string): string {
  const normalized = key.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) throw new Error(`invalid artifact key: ${key}`);
  return normalized;
}

function inside(base: string, candidate: string): boolean {
  const root = resolve(base);
  const path = resolve(candidate);
  return path === root || path.startsWith(`${root}${sep}`);
}

export class LocalArtifactStore implements ArtifactStore {
  readonly root: string;

  constructor(root = join(process.cwd(), "results")) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    const path = join(this.root, safeKey(key));
    if (!inside(this.root, path)) throw new Error(`invalid artifact key: ${key}`);
    return path;
  }

  uri(key: string): string {
    return `local:${safeKey(key)}`;
  }

  async put(key: string, content: Uint8Array | string): Promise<StoredArtifact> {
    const path = this.pathFor(key);
    const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    return {
      key: safeKey(key),
      uri: `local:${safeKey(key)}`,
      size: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }

  async get(key: string): Promise<Uint8Array> {
    return new Uint8Array(await readFile(this.pathFor(key)));
  }

  async list(prefix = ""): Promise<string[]> {
    const base = prefix ? this.pathFor(prefix) : this.root;
    const info = await stat(base).catch(() => undefined);
    if (!info?.isDirectory()) return [];
    const out: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile()) out.push(relative(this.root, path).split(sep).join("/"));
      }
    };
    await walk(base);
    return out.sort();
  }

  async remove(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }
}

export function localArtifactStore(root?: string): LocalArtifactStore {
  return new LocalArtifactStore(root);
}
