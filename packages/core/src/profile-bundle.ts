import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { unzipSync, zipSync } from "fflate";
import type {
  CredentialSlot,
  FeatureRequirements,
  StoredAgentProfile,
  StoredDocumentRef,
  StoredKnowledgeBase,
} from "@kasitek/evals-contracts";
import type { ArtifactStore } from "./artifacts/types.js";
import { validateAgentProfile, type AgentProfile } from "./profiles.js";
import { sha256Json } from "./provenance.js";
import { parseProfileConnectionRequirements } from "./workspace-connections.js";
import type { EvalStore } from "./store/types.js";

export const PROFILE_BUNDLE_LIMITS = {
  maxFiles: 100,
  maxTotalBytes: 100 * 1024 * 1024,
  maxFileBytes: 25 * 1024 * 1024,
} as const;

export type ProfileBundleLimits = {
  maxFiles: number;
  maxTotalBytes: number;
  maxFileBytes: number;
};

export interface ProfileBundleManifest {
  bundleSchemaVersion: "1.0";
  profile: AgentProfile;
  credentials?: CredentialSlot[];
  requires?: FeatureRequirements;
}

export interface ProfileBundleContents {
  manifest: ProfileBundleManifest;
  profile: AgentProfile;
  /** Bundle-relative document path -> bytes. */
  documents: Map<string, Uint8Array>;
}

export interface ImportProfileBundleResult {
  profile: StoredAgentProfile;
  importedDocuments: number;
  createdRevision: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".json": "application/json",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
};

export function mimeTypeForName(name: string): string {
  return MIME_TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeRelativePath(input: string): string {
  const normalized = input.replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = normalized.split("/");
  if (
    !normalized
    || normalized.startsWith("/")
    || /^[a-zA-Z]:/.test(normalized)
    || segments.some((segment) => segment === ".." || segment === "")
  ) {
    throw new Error(`unsafe bundle path: ${input}`);
  }
  return normalized;
}

function assertWithinLimits(documents: Map<string, Uint8Array>, limits: ProfileBundleLimits): void {
  if (documents.size > limits.maxFiles) {
    throw new Error(`profile bundle has too many files: ${documents.size} > ${limits.maxFiles}`);
  }
  let total = 0;
  for (const [name, bytes] of documents) {
    if (bytes.byteLength > limits.maxFileBytes) {
      throw new Error(`profile bundle document too large: ${name} (${bytes.byteLength} bytes)`);
    }
    total += bytes.byteLength;
  }
  if (total > limits.maxTotalBytes) {
    throw new Error(`profile bundle too large: ${total} bytes > ${limits.maxTotalBytes}`);
  }
}

const SECRET_KEY_PATTERN = /^(api[-_]?key|apikey|token|secret|password|passwd|authorization|cookie)$/i;
const PLACEHOLDER_PATTERN = /^\$\{|^<[^>]*>$|^YOUR[_-]/i;

export function assertNoCredentialValues(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoCredentialValues(item, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (SECRET_KEY_PATTERN.test(key) && typeof entry === "string" && entry.trim()) {
      if (!PLACEHOLDER_PATTERN.test(entry) && !/example|redact|placeholder/i.test(entry)) {
        throw new Error(`credential value found at ${childPath}; declare a credential slot instead`);
      }
      continue;
    }
    assertNoCredentialValues(entry, childPath);
  }
}

function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line.trim());
    if (match) map.set(match[2]!, match[1]!);
  }
  return map;
}

function verifyChecksums(documents: Map<string, Uint8Array>, checksumsText: string | undefined): void {
  if (!checksumsText) return;
  for (const [name, expected] of parseChecksums(checksumsText)) {
    const bytes = documents.get(name);
    if (!bytes) throw new Error(`checksum entry missing from bundle: ${name}`);
    if (sha256(bytes) !== expected) throw new Error(`checksum mismatch for bundle document: ${name}`);
  }
}

function isManifestForm(value: unknown): value is ProfileBundleManifest {
  return Boolean(
    value
    && typeof value === "object"
    && !Array.isArray(value)
    && (value as Record<string, unknown>).bundleSchemaVersion === "1.0"
    && (value as Record<string, unknown>).profile,
  );
}

/** Extract inline `{ name, content }` KB documents from a bare profile JSON, if any. */
function extractInlineDocuments(raw: Record<string, unknown>): Map<string, Uint8Array> {
  const documents = new Map<string, Uint8Array>();
  const agent = raw.agent && typeof raw.agent === "object" ? raw.agent as Record<string, unknown> : undefined;
  const bases = Array.isArray(agent?.knowledgeBases) ? agent.knowledgeBases : [];
  for (const base of bases) {
    if (!base || typeof base !== "object") continue;
    const kb = base as Record<string, unknown>;
    const kbName = String(kb.name ?? "knowledge-base");
    const entries = Array.isArray(kb.documents) ? kb.documents : [];
    kb.documents = entries.map((entry) => {
      if (typeof entry === "string") return entry;
      if (entry && typeof entry === "object") {
        const doc = entry as Record<string, unknown>;
        const name = String(doc.name ?? "document.md");
        const content = typeof doc.content === "string" ? doc.content : typeof doc.text === "string" ? doc.text : undefined;
        if (content === undefined) throw new Error(`inline bundle document ${name} has no text content`);
        const path = safeRelativePath(`documents/${kbName}/${name}`);
        documents.set(path, Buffer.from(content, "utf8"));
        return path;
      }
      return String(entry);
    });
  }
  return documents;
}

function referencedDocumentPaths(profile: AgentProfile): string[] {
  const paths: string[] = [];
  for (const kb of profile.agent.knowledgeBases ?? []) {
    for (const doc of kb.documents ?? []) paths.push(safeRelativePath(doc));
  }
  return [...new Set(paths)];
}

function buildContents(
  manifest: ProfileBundleManifest,
  documents: Map<string, Uint8Array>,
  limits: ProfileBundleLimits,
): ProfileBundleContents {
  assertNoCredentialValues(manifest);
  if (manifest.requires) parseProfileConnectionRequirements(manifest.requires);
  const profile = validateAgentProfile(manifest.profile);
  for (const path of referencedDocumentPaths(profile)) {
    if (!documents.has(path)) throw new Error(`bundle is missing referenced document: ${path}`);
  }
  assertWithinLimits(documents, limits);
  return {
    manifest: {
      bundleSchemaVersion: "1.0",
      profile,
      ...(manifest.credentials ? { credentials: manifest.credentials } : {}),
      ...(manifest.requires ? { requires: manifest.requires } : {}),
    },
    profile,
    documents,
  };
}

async function contentsFromEntries(
  entries: Map<string, Uint8Array>,
  manifestRaw: unknown,
  limits: ProfileBundleLimits,
): Promise<ProfileBundleContents> {
  if (!isManifestForm(manifestRaw)) throw new Error("profile bundle manifest.json must contain bundleSchemaVersion 1.0 and a profile");
  const profile = validateAgentProfile(manifestRaw.profile);
  const documents = new Map<string, Uint8Array>();
  for (const path of referencedDocumentPaths(profile)) {
    const bytes = entries.get(path);
    if (!bytes) throw new Error(`bundle is missing referenced document: ${path}`);
    documents.set(path, bytes);
  }
  verifyChecksums(documents, entries.get("checksums.sha256") ? Buffer.from(entries.get("checksums.sha256")!).toString("utf8") : undefined);
  return buildContents(manifestRaw, documents, limits);
}

async function contentsFromJsonText(
  text: string,
  baseDir: string | undefined,
  limits: ProfileBundleLimits,
): Promise<ProfileBundleContents> {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (isManifestForm(raw)) {
    const documents = new Map<string, Uint8Array>();
    const profile = validateAgentProfile(raw.profile);
    for (const path of referencedDocumentPaths(profile)) {
      if (!baseDir) throw new Error(`inline bundle is missing referenced document: ${path}`);
      documents.set(path, new Uint8Array(await readFile(join(baseDir, path))));
    }
    return buildContents(raw, documents, limits);
  }
  const inline = extractInlineDocuments(raw);
  const profile = validateAgentProfile(raw);
  const documents = new Map(inline);
  for (const path of referencedDocumentPaths(profile)) {
    if (documents.has(path)) continue;
    if (!baseDir) throw new Error(`inline bundle is missing referenced document: ${path}`);
    documents.set(path, new Uint8Array(await readFile(join(baseDir, path))));
  }
  return buildContents(
    {
      bundleSchemaVersion: "1.0",
      profile,
    },
    documents,
    limits,
  );
}

export async function readProfileBundle(
  input: string | Uint8Array,
  options: { limits?: ProfileBundleLimits } = {},
): Promise<ProfileBundleContents> {
  const limits = options.limits ?? PROFILE_BUNDLE_LIMITS;
  if (typeof input === "string") {
    const info = await stat(input);
    if (info.isDirectory()) {
      const manifestText = await readFile(join(input, "manifest.json"), "utf8").catch(() => undefined);
      if (!manifestText) throw new Error(`profile bundle directory is missing manifest.json: ${input}`);
      const root = resolve(input);
      const manifest = JSON.parse(manifestText) as unknown;
      if (!isManifestForm(manifest)) throw new Error("profile bundle manifest.json must contain bundleSchemaVersion 1.0 and a profile");
      const profile = validateAgentProfile(manifest.profile);
      const documents = new Map<string, Uint8Array>();
      for (const path of referencedDocumentPaths(profile)) {
        const resolved = resolve(root, path);
        if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) throw new Error(`unsafe bundle path: ${path}`);
        documents.set(path, new Uint8Array(await readFile(resolved)));
      }
      const checksums = await readFile(join(input, "checksums.sha256"), "utf8").catch(() => undefined);
      verifyChecksums(documents, checksums);
      return buildContents(manifest, documents, limits);
    }
    const bytes = new Uint8Array(await readFile(input));
    if (input.toLowerCase().endsWith(".zip") || (bytes[0] === 0x50 && bytes[1] === 0x4b)) {
      const rawEntries = unzipSync(bytes);
      if (!rawEntries["manifest.json"]) throw new Error("profile bundle zip is missing manifest.json");
      const entries = new Map(Object.entries(rawEntries).map(([k, v]) => [safeRelativePath(k), v]));
      return contentsFromEntries(entries, JSON.parse(Buffer.from(rawEntries["manifest.json"]).toString("utf8")), limits);
    }
    return contentsFromJsonText(Buffer.from(bytes).toString("utf8"), dirname(resolve(input)), limits);
  }
  if (input[0] === 0x50 && input[1] === 0x4b) {
    const rawEntries = unzipSync(input);
    if (rawEntries["manifest.json"]) {
      const entries = new Map(Object.entries(rawEntries).map(([k, v]) => [safeRelativePath(k), v]));
      return contentsFromEntries(entries, JSON.parse(Buffer.from(rawEntries["manifest.json"]).toString("utf8")), limits);
    }
    throw new Error("profile bundle zip is missing manifest.json");
  }
  return contentsFromJsonText(Buffer.from(input).toString("utf8"), undefined, limits);
}

export function storedProfileHash(spec: {
  id: string;
  title: string;
  description?: string;
  agent: StoredAgentProfile["agent"];
  credentials?: CredentialSlot[];
  requires?: FeatureRequirements;
}): string {
  return sha256Json(spec as unknown as Parameters<typeof sha256Json>[0]);
}

export interface ImportProfileBundleOptions {
  limits?: ProfileBundleLimits;
  source?: StoredAgentProfile["source"];
  now?: string;
}

export async function importProfileContents(
  store: EvalStore,
  artifacts: ArtifactStore,
  contents: ProfileBundleContents,
  options: ImportProfileBundleOptions = {},
): Promise<ImportProfileBundleResult> {
  const { profile, manifest } = contents;
  const storedBases: StoredKnowledgeBase[] = [];
  let importedDocuments = 0;
  for (const kb of profile.agent.knowledgeBases ?? []) {
    const refs: StoredDocumentRef[] = [];
    for (const docPath of kb.documents ?? []) {
      const bytes = contents.documents.get(safeRelativePath(docPath))!;
      const hash = sha256(bytes);
      const name = basename(docPath.replaceAll("\\", "/"));
      const stored = await artifacts.put(`documents/${hash}/${name}`, bytes);
      importedDocuments += 1;
      refs.push({
        name,
        sha256: hash,
        sizeBytes: bytes.byteLength,
        mimeType: mimeTypeForName(name),
        artifactKey: stored.key,
      });
    }
    storedBases.push({
      name: kb.name,
      ...(kb.description ? { description: kb.description } : {}),
      ...(kb.citationMode ? { citationMode: kb.citationMode } : {}),
      documents: refs,
    });
  }
  const agent: StoredAgentProfile["agent"] = {
    name: profile.agent.name,
    instructions: profile.agent.instructions,
    model: profile.agent.model,
    ...(profile.agent.builtinTools ? { builtinTools: profile.agent.builtinTools } : {}),
    ...(profile.agent.tools ? { tools: profile.agent.tools as StoredAgentProfile["agent"]["tools"] } : {}),
    ...(profile.agent.toolConfigIds?.length ? { toolConfigIds: profile.agent.toolConfigIds } : {}),
    ...(profile.agent.toolBindings?.length ? { toolBindings: profile.agent.toolBindings } : {}),
    ...(profile.agent.webSearchProvider ? { webSearchProvider: profile.agent.webSearchProvider } : {}),
    ...(profile.agent.mcpConnectionConfigIds?.length ? { mcpConnectionConfigIds: profile.agent.mcpConnectionConfigIds } : {}),
    ...(profile.agent.mcpCatalogueIds?.length ? { mcpCatalogueIds: profile.agent.mcpCatalogueIds } : {}),
    ...(storedBases.length > 0 ? { knowledgeBases: storedBases } : {}),
    ...(profile.agent.citationMode ? { citationMode: profile.agent.citationMode } : {}),
    ...(profile.agent.sessionPolicy ? { sessionPolicy: profile.agent.sessionPolicy as StoredAgentProfile["agent"]["sessionPolicy"] } : {}),
    ...(profile.agent.limits ? { limits: profile.agent.limits as StoredAgentProfile["agent"]["limits"] } : {}),
    ...(profile.agent.metadata ? { metadata: profile.agent.metadata as StoredAgentProfile["agent"]["metadata"] } : {}),
  };
  const hashInput = {
    id: profile.id,
    title: profile.title,
    ...(profile.description ? { description: profile.description } : {}),
    agent,
    ...(manifest.credentials ? { credentials: manifest.credentials } : {}),
    ...(manifest.requires ? { requires: manifest.requires } : {}),
  };
  const contentHash = storedProfileHash(hashInput);
  const existing = await store.getAgentProfile(profile.id);
  const now = options.now ?? new Date().toISOString();
  if (existing?.contentHash === contentHash) {
    return { profile: existing, importedDocuments, createdRevision: false };
  }
  // Legacy workspace file migration must not clobber a profile that was authored
  // or explicitly imported through the lifecycle (manual/import/export).
  if (existing && options.source === "file" && existing.source !== "file") {
    return { profile: existing, importedDocuments, createdRevision: false };
  }
  const record: StoredAgentProfile = {
    id: profile.id,
    revision: (existing?.revision ?? 0) + 1,
    contentHash,
    title: profile.title,
    ...(profile.description ? { description: profile.description } : {}),
    agent,
    ...(manifest.credentials ? { credentials: manifest.credentials } : {}),
    ...(manifest.requires ? { requires: manifest.requires } : {}),
    source: options.source ?? "import",
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await store.saveAgentProfile(record);
  return { profile: record, importedDocuments, createdRevision: true };
}

export async function importProfileBundle(
  store: EvalStore,
  artifacts: ArtifactStore,
  input: string | Uint8Array,
  options: ImportProfileBundleOptions = {},
): Promise<ImportProfileBundleResult> {
  const contents = await readProfileBundle(input, { limits: options.limits });
  return importProfileContents(store, artifacts, contents, options);
}

export interface ExportProfileBundleResult {
  target: string;
  files: string[];
}

export async function exportProfileBundle(
  store: EvalStore,
  artifacts: ArtifactStore,
  profileId: string,
  target: string,
): Promise<ExportProfileBundleResult> {
  const stored = await store.getAgentProfile(profileId);
  if (!stored) throw new Error(`agent profile not found: ${profileId}`);
  const documents = new Map<string, Uint8Array>();
  const kbSpecs: Array<{ name: string; description?: string; citationMode?: StoredKnowledgeBase["citationMode"]; documents: string[] }> = [];
  for (const kb of stored.agent.knowledgeBases ?? []) {
    const paths: string[] = [];
    for (const doc of kb.documents) {
      const bundlePath = safeRelativePath(`documents/${kb.name}/${doc.name}`);
      documents.set(bundlePath, await artifacts.get(doc.artifactKey));
      paths.push(bundlePath);
    }
    kbSpecs.push({
      name: kb.name,
      ...(kb.description ? { description: kb.description } : {}),
      ...(kb.citationMode ? { citationMode: kb.citationMode } : {}),
      documents: paths,
    });
  }
  const manifest: ProfileBundleManifest = {
    bundleSchemaVersion: "1.0",
    profile: {
      schemaVersion: "1.0",
      id: stored.id,
      title: stored.title,
      ...(stored.description ? { description: stored.description } : {}),
      agent: {
        name: stored.agent.name,
        instructions: stored.agent.instructions,
        model: stored.agent.model,
        ...(stored.agent.builtinTools ? { builtinTools: stored.agent.builtinTools } : {}),
        ...(stored.agent.tools ? { tools: stored.agent.tools as unknown as AgentProfile["agent"]["tools"] } : {}),
        ...(stored.agent.toolConfigIds?.length ? { toolConfigIds: stored.agent.toolConfigIds } : {}),
        ...(stored.agent.toolBindings?.length ? { toolBindings: stored.agent.toolBindings } : {}),
        ...(stored.agent.webSearchProvider ? { webSearchProvider: stored.agent.webSearchProvider } : {}),
        ...(stored.agent.mcpConnectionConfigIds?.length ? { mcpConnectionConfigIds: stored.agent.mcpConnectionConfigIds } : {}),
        ...(stored.agent.mcpCatalogueIds?.length ? { mcpCatalogueIds: stored.agent.mcpCatalogueIds } : {}),
        ...(kbSpecs.length > 0 ? { knowledgeBases: kbSpecs } : {}),
        ...(stored.agent.citationMode ? { citationMode: stored.agent.citationMode } : {}),
        ...(stored.agent.sessionPolicy ? { sessionPolicy: stored.agent.sessionPolicy as unknown as AgentProfile["agent"]["sessionPolicy"] } : {}),
        ...(stored.agent.limits ? { limits: stored.agent.limits as unknown as AgentProfile["agent"]["limits"] } : {}),
        ...(stored.agent.metadata ? { metadata: stored.agent.metadata as unknown as AgentProfile["agent"]["metadata"] } : {}),
      },
    },
    ...(stored.credentials ? { credentials: stored.credentials } : {}),
    ...(stored.requires ? { requires: stored.requires } : {}),
  };
  assertNoCredentialValues(manifest);
  const checksumLines = [...documents.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, bytes]) => `${sha256(bytes)}  ${name}`);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const files = ["manifest.json", ...documents.keys(), "checksums.sha256"].sort();

  if (target.toLowerCase().endsWith(".zip")) {
    const entries: Record<string, Uint8Array> = {
      "manifest.json": Buffer.from(manifestText, "utf8"),
      "checksums.sha256": Buffer.from(`${checksumLines.join("\n")}\n`, "utf8"),
    };
    for (const [name, bytes] of documents) entries[name] = bytes;
    await mkdir(dirname(resolve(target)), { recursive: true });
    await writeFile(target, zipSync(entries));
    return { target, files };
  }

  await mkdir(target, { recursive: true });
  await writeFile(join(target, "manifest.json"), manifestText, "utf8");
  await writeFile(join(target, "checksums.sha256"), `${checksumLines.join("\n")}\n`, "utf8");
  for (const [name, bytes] of documents) {
    const destination = join(target, name);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
  return { target, files };
}

export interface StoredAgentProfileDraft {
  id: string;
  title: string;
  description?: string;
  agent: StoredAgentProfile["agent"];
  credentials?: CredentialSlot[];
  requires?: FeatureRequirements;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate a stored-profile draft (as produced by the manual builder).
 * The agent spec itself is validated by the same rules as file profiles;
 * knowledge-base documents must already be stored document references.
 */
export function validateStoredProfileDraft(raw: unknown): StoredAgentProfileDraft {
  if (!isRecord(raw)) throw new Error("agent profile draft must be an object");
  const agentRaw = isRecord(raw.agent) ? raw.agent : undefined;
  if (!agentRaw) throw new Error("agent profile draft requires an agent object");

  const rawBases = Array.isArray(agentRaw.knowledgeBases) ? agentRaw.knowledgeBases : [];
  const storedBases: StoredKnowledgeBase[] = [];
  for (const [index, entry] of rawBases.entries()) {
    if (!isRecord(entry)) throw new Error(`agent.knowledgeBases[${index}] must be an object`);
    const kbName = typeof entry.name === "string" ? entry.name : "";
    if (!kbName) throw new Error(`agent.knowledgeBases[${index}].name is required`);
    const rawDocs = Array.isArray(entry.documents) ? entry.documents : [];
    const documents: StoredDocumentRef[] = [];
    for (const [docIndex, doc] of rawDocs.entries()) {
      if (!isRecord(doc)) {
        throw new Error(`agent.knowledgeBases[${index}].documents[${docIndex}] must be a stored document reference (upload the document first)`);
      }
      const name = typeof doc.name === "string" ? doc.name : "";
      const sha256 = typeof doc.sha256 === "string" ? doc.sha256 : "";
      const artifactKey = typeof doc.artifactKey === "string" ? doc.artifactKey : "";
      if (!name || !/^[a-f0-9]{64}$/i.test(sha256) || typeof doc.sizeBytes !== "number" || !(doc.sizeBytes >= 0) || typeof doc.mimeType !== "string" || !artifactKey) {
        throw new Error(`agent.knowledgeBases[${index}].documents[${docIndex}] is not a valid stored document reference`);
      }
      documents.push({ name, sha256: sha256.toLowerCase(), sizeBytes: doc.sizeBytes, mimeType: doc.mimeType, artifactKey });
    }
    storedBases.push({
      name: kbName,
      ...(typeof entry.description === "string" && entry.description ? { description: entry.description } : {}),
      ...(entry.citationMode ? { citationMode: entry.citationMode as StoredKnowledgeBase["citationMode"] } : {}),
      documents,
    });
  }

  const candidate = {
    schemaVersion: "1.0",
    id: raw.id,
    title: raw.title,
    ...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
    agent: {
      ...agentRaw,
      knowledgeBases: storedBases.map((kb) => ({ ...kb, documents: kb.documents.map((doc) => doc.name) })),
    },
  };
  const validated = validateAgentProfile(candidate);

  let credentials: CredentialSlot[] | undefined;
  if (raw.credentials !== undefined) {
    if (!Array.isArray(raw.credentials)) throw new Error("credentials must be an array of credential slots");
    const seen = new Set<string>();
    credentials = raw.credentials.map((entry, index) => {
      if (!isRecord(entry)) throw new Error(`credentials[${index}] must be an object`);
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      const target = typeof entry.target === "string" ? entry.target.trim() : "";
      if (!name || !label || !target) throw new Error(`credentials[${index}] requires name, label, and target`);
      if (seen.has(name)) throw new Error(`duplicate credential slot: ${name}`);
      seen.add(name);
      return { name, label, required: entry.required === true, target };
    });
  }

  let requires: FeatureRequirements | undefined;
  if (raw.requires !== undefined) {
    if (!isRecord(raw.requires)) throw new Error("requires must be an object");
    const connectionRequirements = parseProfileConnectionRequirements(raw.requires);
    requires = {
      ...(Array.isArray(raw.requires.features) ? { features: raw.requires.features.map(String).filter(Boolean) } : {}),
      ...(Array.isArray(raw.requires.toolRefs) ? { toolRefs: raw.requires.toolRefs.map(String).filter(Boolean) } : {}),
      ...connectionRequirements,
    };
  }

  return {
    id: validated.id,
    title: validated.title,
    ...(validated.description ? { description: validated.description } : {}),
    agent: {
      name: validated.agent.name,
      instructions: validated.agent.instructions,
      model: validated.agent.model,
      ...(validated.agent.builtinTools ? { builtinTools: validated.agent.builtinTools } : {}),
      ...(validated.agent.tools ? { tools: validated.agent.tools as StoredAgentProfile["agent"]["tools"] } : {}),
      ...(validated.agent.toolConfigIds?.length ? { toolConfigIds: validated.agent.toolConfigIds } : {}),
      ...(validated.agent.toolBindings?.length ? { toolBindings: validated.agent.toolBindings } : {}),
      ...(validated.agent.toolBindings?.length ? { toolBindings: validated.agent.toolBindings } : {}),
      ...(validated.agent.webSearchProvider ? { webSearchProvider: validated.agent.webSearchProvider } : {}),
      ...(validated.agent.mcpConnectionConfigIds?.length ? { mcpConnectionConfigIds: validated.agent.mcpConnectionConfigIds } : {}),
      ...(validated.agent.mcpCatalogueIds?.length ? { mcpCatalogueIds: validated.agent.mcpCatalogueIds } : {}),
      ...(storedBases.length > 0 ? { knowledgeBases: storedBases } : {}),
      ...(validated.agent.citationMode ? { citationMode: validated.agent.citationMode } : {}),
      ...(validated.agent.sessionPolicy ? { sessionPolicy: validated.agent.sessionPolicy as StoredAgentProfile["agent"]["sessionPolicy"] } : {}),
      ...(validated.agent.limits ? { limits: validated.agent.limits as StoredAgentProfile["agent"]["limits"] } : {}),
      ...(validated.agent.metadata ? { metadata: validated.agent.metadata as StoredAgentProfile["agent"]["metadata"] } : {}),
    },
    ...(credentials ? { credentials } : {}),
    ...(requires ? { requires } : {}),
  };
}

export interface SaveStoredProfileDraftResult {
  profile: StoredAgentProfile;
  createdRevision: boolean;
}

/** Persist a validated manual draft as a new revision only when content changed. */
export async function saveStoredProfileDraft(
  store: EvalStore,
  draft: StoredAgentProfileDraft,
  options: { source?: StoredAgentProfile["source"]; now?: string } = {},
): Promise<SaveStoredProfileDraftResult> {
  const contentHash = storedProfileHash({
    id: draft.id,
    title: draft.title,
    ...(draft.description ? { description: draft.description } : {}),
    agent: draft.agent,
    ...(draft.credentials ? { credentials: draft.credentials } : {}),
    ...(draft.requires ? { requires: draft.requires } : {}),
  });
  const existing = await store.getAgentProfile(draft.id);
  if (existing?.contentHash === contentHash) {
    return { profile: existing, createdRevision: false };
  }
  const now = options.now ?? new Date().toISOString();
  const record: StoredAgentProfile = {
    id: draft.id,
    revision: (existing?.revision ?? 0) + 1,
    contentHash,
    title: draft.title,
    ...(draft.description ? { description: draft.description } : {}),
    agent: draft.agent,
    ...(draft.credentials ? { credentials: draft.credentials } : {}),
    ...(draft.requires ? { requires: draft.requires } : {}),
    source: options.source ?? "manual",
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await store.saveAgentProfile(record);
  return { profile: record, createdRevision: true };
}

export interface ImportFileProfilesResult {
  profiles: StoredAgentProfile[];
  revisionsCreated: number;
  errors: Array<{ file: string; message: string }>;
}

async function expandLegacyDocuments(profilePath: string, patterns: string[]): Promise<string[]> {
  const base = dirname(resolve(profilePath));
  const files = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.includes("*")) {
      const directory = resolve(base, dirname(pattern));
      const namePattern = basename(pattern);
      const regex = new RegExp(`^${namePattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && regex.test(entry.name)) files.add(join(directory, entry.name));
      }
      continue;
    }
    files.add(isAbsolute(pattern) ? pattern : resolve(base, pattern));
  }
  return [...files].sort();
}

/**
 * Import one legacy workspace profile file (JSON/YAML, KB documents referenced by
 * path or single-segment glob relative to the profile file) into the store.
 */
export async function importFileProfile(
  store: EvalStore,
  artifacts: ArtifactStore,
  profilePath: string,
  options: ImportProfileBundleOptions = {},
): Promise<ImportProfileBundleResult> {
  const text = await readFile(profilePath, "utf8");
  const raw = (/\.(ya?ml)$/i.test(profilePath) ? parseYaml(text) : JSON.parse(text)) as Record<string, unknown>;
  const inline = extractInlineDocuments(raw);
  const validated = validateAgentProfile(raw);
  const documents = new Map<string, Uint8Array>(inline);
  const kbSpecs: NonNullable<AgentProfile["agent"]["knowledgeBases"]> = [];
  for (const kb of validated.agent.knowledgeBases ?? []) {
    const bundlePaths: string[] = [];
    for (const doc of kb.documents ?? []) {
      const safe = safeRelativePath(doc);
      if (documents.has(safe)) {
        bundlePaths.push(safe);
        continue;
      }
      const expanded = await expandLegacyDocuments(profilePath, [doc]);
      const readable = expanded.filter((path) => !path.includes("*"));
      if (readable.length === 0) {
        throw new Error(`no documents matched for knowledge base ${kb.name}`);
      }
      for (const absolute of readable) {
        const bundlePath = safeRelativePath(`documents/${kb.name}/${basename(absolute)}`);
        const bytes = new Uint8Array(await readFile(absolute));
        const existing = documents.get(bundlePath);
        if (existing && sha256(existing) !== sha256(bytes)) {
          throw new Error(`duplicate bundle document with different content: ${bundlePath}`);
        }
        documents.set(bundlePath, bytes);
        bundlePaths.push(bundlePath);
      }
    }
    kbSpecs.push({ ...kb, documents: bundlePaths });
  }
  const profile: AgentProfile = {
    ...validated,
    agent: {
      ...validated.agent,
      ...(kbSpecs.length > 0 ? { knowledgeBases: kbSpecs } : {}),
    },
  };
  assertWithinLimits(documents, options.limits ?? PROFILE_BUNDLE_LIMITS);
  return importProfileContents(
    store,
    artifacts,
    { manifest: { bundleSchemaVersion: "1.0", profile }, profile, documents },
    { ...options, source: options.source ?? "file" },
  );
}

/**
 * Import every profile file under a workspace `profiles/` directory (recursive).
 * Per-file failures are collected instead of aborting the whole migration.
 */
export async function importFileProfiles(
  store: EvalStore,
  artifacts: ArtifactStore,
  profilesDir: string,
  options: ImportProfileBundleOptions = {},
): Promise<ImportFileProfilesResult> {
  const result: ImportFileProfilesResult = { profiles: [], revisionsCreated: 0, errors: [] };
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.(json|ya?ml)$/i.test(entry.name)) files.push(path);
    }
  };
  await walk(profilesDir);
  for (const file of files.sort()) {
    try {
      const imported = await importFileProfile(store, artifacts, file, options);
      result.profiles.push(imported.profile);
      if (imported.createdRevision) result.revisionsCreated += 1;
    } catch (error) {
      result.errors.push({
        file: relative(profilesDir, file).split(sep).join("/"),
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  result.profiles.sort((a, b) => a.id.localeCompare(b.id));
  return result;
}
