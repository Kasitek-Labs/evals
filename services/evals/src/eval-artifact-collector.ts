import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { EvalsConfig } from "./config.js";
import type { AgentTrace } from "./chat-types.js";
import {
  ownerFetch,
  ownerRequest,
  readOwnerSession,
  type OwnerSession,
} from "./product-agents.js";
import type { SandboxDetail } from "./store.js";

type Json = Record<string, unknown>;

export type ArtifactStatus = "complete" | "partial" | "unavailable" | "not_configured";

export interface StagedArtifactEntry {
  id: string | null;
  taskId: string | null;
  name: string;
  path: string | null;
  bytes: number;
  contentType: string;
  sha256: string | null;
  verified: boolean;
  status: "ok" | "failed" | "skipped";
  reason: string | null;
}

export interface StagedArtifactManifest {
  schemaVersion: "kasitek-eval-artifacts.v1";
  status: ArtifactStatus;
  reason: string | null;
  generatedAt: string;
  entries: StagedArtifactEntry[];
  nativeExport: {
    status: "complete" | "unavailable";
    reason: string | null;
    path: string | null;
  };
}

export interface StagedArtifactFile {
  path: string;
  content: Buffer;
}

export interface StagedArtifacts {
  manifest: StagedArtifactManifest;
  files: StagedArtifactFile[];
  nativeExport: Buffer | null;
}

export interface ArtifactDownload {
  content: Uint8Array;
  contentType?: string;
}

export interface ArtifactCollectorOptions {
  download?: (path: string) => Promise<ArtifactDownload>;
  historyExport?: (taskId: string) => Promise<unknown>;
}

const MAX_ENTRIES = 100;

function objects(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter((item): item is Json =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function safeName(value: unknown, fallback: string): string {
  const text = String(value ?? "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 100);
  return text || fallback;
}

function artifactName(artifactId: string, name: unknown): string {
  return `${safeName(artifactId, "artifact")}-${safeName(name, "file")}`;
}

function normalizeDigest(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/^sha256[:=]/, "");
  return /^[a-f0-9]{64}$/.test(normalized) ? normalized : null;
}

function artifactBytes(value: unknown): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function stagingDirectory(config: EvalsConfig, attemptId: string): string {
  return join(config.stagingDir, attemptId);
}

function baseManifest(
  status: ArtifactStatus,
  reason: string | null,
  entries: StagedArtifactEntry[] = [],
  nativeExport: StagedArtifactManifest["nativeExport"] = {
    status: "unavailable",
    reason: null,
    path: null,
  },
): StagedArtifactManifest {
  return {
    schemaVersion: "kasitek-eval-artifacts.v1",
    status,
    reason,
    generatedAt: new Date().toISOString(),
    entries,
    nativeExport,
  };
}

async function writeManifest(
  directory: string,
  manifest: StagedArtifactManifest,
): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

function ownerDownloader(session: OwnerSession, cookieName: string) {
  return async (path: string): Promise<ArtifactDownload> => {
    const response = await ownerFetch(session, cookieName, path);
    if (!response.ok) {
      throw new Error(`Artifact download failed with HTTP ${response.status}`);
    }
    return {
      content: new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? undefined,
    };
  };
}

/** Collect declared task artifacts into the attempt staging directory. */
export async function collectAttemptArtifacts(
  config: EvalsConfig,
  attemptId: string,
  sandbox: SandboxDetail,
  traces: AgentTrace[],
  taskIds: string[],
  options: ArtifactCollectorOptions = {},
): Promise<StagedArtifactManifest> {
  const directory = stagingDirectory(config, attemptId);
  await rm(directory, { recursive: true, force: true });
  await mkdir(join(directory, "artifacts"), { recursive: true, mode: 0o700 });
  await mkdir(join(directory, "agent"), { recursive: true, mode: 0o700 });

  const runtime = sandbox.sandbox.runtime as Record<string, unknown>;
  if (runtime.kind === "api") {
    const manifest = baseManifest(
      "unavailable",
      "Application API does not expose artifact export yet",
      [],
      {
        status: "unavailable",
        reason: "Application API does not expose history export yet",
        path: null,
      },
    );
    await writeManifest(directory, manifest);
    return manifest;
  }
  if (sandbox.sandbox.product !== "agents") {
    const manifest = baseManifest(
      "unavailable",
      "Artifact export is only available for Agents sandboxes",
      [],
      {
        status: "unavailable",
        reason: "History export is only available for Agents sandboxes",
        path: null,
      },
    );
    await writeManifest(directory, manifest);
    return manifest;
  }

  let session: OwnerSession;
  try {
    session = await readOwnerSession(config, sandbox);
  } catch (error) {
    const manifest = baseManifest(
      "unavailable",
      error instanceof Error ? error.message : String(error),
    );
    await writeManifest(directory, manifest);
    return manifest;
  }

  const download = options.download ?? ownerDownloader(session, "agents_session");
  const artifacts = new Map<string, { artifact: Json; taskId: string | null }>();
  for (const trace of traces) {
    for (const artifact of objects(trace.artifacts)) {
      const id = artifact.id == null ? null : String(artifact.id);
      if (!id || artifacts.has(id)) continue;
      artifacts.set(id, {
        artifact,
        taskId: artifact.taskId == null
          ? trace.task?.id == null ? null : String(trace.task.id)
          : String(artifact.taskId),
      });
    }
  }

  const entries: StagedArtifactEntry[] = [];
  let totalBytes = 0;
  for (const [id, { artifact, taskId }] of [...artifacts.entries()].slice(0, MAX_ENTRIES)) {
    const name = String(artifact.name ?? artifact.title ?? "artifact");
    const downloadPath = typeof artifact.downloadPath === "string" ? artifact.downloadPath : "";
    const contentType = String(artifact.contentType ?? "application/octet-stream");
    const declaredBytes = artifactBytes(artifact.bytes);
    if (!downloadPath) {
      entries.push({
        id,
        taskId,
        name,
        path: null,
        bytes: declaredBytes,
        contentType,
        sha256: null,
        verified: false,
        status: "failed",
        reason: "Artifact has no download path",
      });
      continue;
    }
    try {
      const downloaded = await download(downloadPath);
      const content = Buffer.from(downloaded.content);
      if (content.byteLength > config.artifactMaxBytes) {
        entries.push({
          id,
          taskId,
          name,
          path: null,
          bytes: content.byteLength,
          contentType: downloaded.contentType ?? contentType,
          sha256: null,
          verified: false,
          status: "failed",
          reason: `Artifact exceeds ${config.artifactMaxBytes} bytes`,
        });
        continue;
      }
      if (totalBytes + content.byteLength > config.artifactMaxTotalBytes) {
        entries.push({
          id,
          taskId,
          name,
          path: null,
          bytes: content.byteLength,
          contentType: downloaded.contentType ?? contentType,
          sha256: null,
          verified: false,
          status: "failed",
          reason: `Total artifact bytes exceed ${config.artifactMaxTotalBytes}`,
        });
        continue;
      }
      const sha256 = createHash("sha256").update(content).digest("hex");
      const expected = normalizeDigest(
        artifact.contentDigest ?? artifact.sha256 ?? artifact.digest,
      );
      if (expected && expected !== sha256) {
        entries.push({
          id,
          taskId,
          name,
          path: null,
          bytes: content.byteLength,
          contentType: downloaded.contentType ?? contentType,
          sha256,
          verified: false,
          status: "failed",
          reason: "Artifact SHA-256 does not match contentDigest",
        });
        continue;
      }
      const path = artifactName(id, name);
      await writeFile(join(directory, "artifacts", path), content);
      totalBytes += content.byteLength;
      entries.push({
        id,
        taskId,
        name,
        path,
        bytes: content.byteLength,
        contentType: downloaded.contentType ?? contentType,
        sha256,
        verified: Boolean(expected),
        status: "ok",
        reason: null,
      });
    } catch (error) {
      entries.push({
        id,
        taskId,
        name,
        path: null,
        bytes: declaredBytes,
        contentType,
        sha256: null,
        verified: false,
        status: "failed",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let nativeExport: StagedArtifactManifest["nativeExport"] = {
    status: "unavailable",
    reason: "No task id was recorded",
    path: null,
  };
  const taskId = taskIds[taskIds.length - 1];
  if (taskId) {
    try {
      const value = options.historyExport
        ? await options.historyExport(taskId)
        : await ownerRequest(
            session,
            "agents_session",
            "GET",
            `/api/organizations/${encodeURIComponent(session.organizationId)}/tasks/${encodeURIComponent(taskId)}/history-export`,
          );
      await writeFile(
        join(directory, "agent", "native-export.json"),
        JSON.stringify(value, null, 2),
        "utf8",
      );
      nativeExport = {
        status: "complete",
        reason: null,
        path: "agent/native-export.json",
      };
    } catch (error) {
      nativeExport = {
        status: "unavailable",
        reason: error instanceof Error ? error.message : String(error),
        path: null,
      };
    }
  }

  const failed = entries.filter((entry) => entry.status === "failed").length;
  const manifest = baseManifest(
    failed > 0 ? "partial" : "complete",
    failed > 0 ? `${failed} artifact(s) could not be collected` : null,
    entries,
    nativeExport,
  );
  await writeManifest(directory, manifest);
  return manifest;
}

/** Read a staged attempt safely for copying into a job bundle. */
export async function readStagedArtifacts(
  config: EvalsConfig,
  attemptId: string,
): Promise<StagedArtifacts | null> {
  const directory = stagingDirectory(config, attemptId);
  let manifest: StagedArtifactManifest;
  try {
    manifest = JSON.parse(
      await readFile(join(directory, "manifest.json"), "utf8"),
    ) as StagedArtifactManifest;
  } catch {
    return null;
  }
  if (manifest.schemaVersion !== "kasitek-eval-artifacts.v1") return null;
  const files: StagedArtifactFile[] = [];
  for (const entry of manifest.entries ?? []) {
    if (entry.status !== "ok" || !entry.path) continue;
    const root = join(directory, "artifacts");
    const target = resolve(root, entry.path);
    const relativePath = relative(root, target);
    if (!relativePath || relativePath.startsWith("..") || relativePath.includes("\0")) continue;
    try {
      files.push({ path: relativePath, content: await readFile(target) });
    } catch {
      // Keep the manifest entry; a missing staged file is a collection failure.
    }
  }
  let nativeExport: Buffer | null = null;
  if (manifest.nativeExport?.status === "complete") {
    try {
      nativeExport = await readFile(join(directory, "agent", "native-export.json"));
    } catch {
      nativeExport = null;
    }
  }
  return { manifest, files, nativeExport };
}

export async function removeStagedArtifacts(
  config: EvalsConfig,
  attemptId: string,
): Promise<void> {
  await rm(stagingDirectory(config, attemptId), { recursive: true, force: true });
}
