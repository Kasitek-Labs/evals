import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { randomUUID } from "node:crypto";
import type { ProviderConfigRecord, WebSearchCredentialRecord, WebSearchProviderId } from "@kasitek/evals-contracts";
import type { EvalStore } from "./store/types.js";

/**
 * Secrets vault for global provider credentials.
 *
 * API keys are encrypted with AES-256-GCM using a key derived (SHA-256) from the
 * `EVALS_SECRETS_KEY` environment variable. The plaintext key never leaves the
 * evals server process except when pushed to a user’s own agent server at deploy
 * time. Losing/changing the env key makes stored secrets undecryptable by design.
 */
export interface StoredProviderConfig {
  id: string;
  name: string;
  preset: string;
  baseUrl: string;
  model: string;
  encryptedKey: string;
  createdAt: string;
  updatedAt: string;
}

export function secretsConfigured(): boolean {
  return Boolean(process.env.EVALS_SECRETS_KEY?.trim());
}

function keyBuffer(): Buffer {
  const material = process.env.EVALS_SECRETS_KEY?.trim();
  if (!material) {
    throw new Error("EVALS_SECRETS_KEY is not set; set it in the environment to store provider credentials");
  }
  return createHash("sha256").update(material).digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBuffer(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptSecret(payload: string): string {
  const [version, ivB64, tagB64, ciphertextB64] = payload.split(":");
  if (version !== "v1" || !ivB64 || !tagB64 || !ciphertextB64) {
    throw new Error("stored secret has an unsupported format");
  }
  const decipher = createDecipheriv("aes-256-gcm", keyBuffer(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextB64, "base64")), decipher.final()]).toString("utf8");
}

export function maskedKeyFor(encryptedKey: string): string | null {
  if (!encryptedKey) return null;
  try {
    const plain = decryptSecret(encryptedKey);
    return plain ? `••••${plain.slice(-4)}` : null;
  } catch {
    return null;
  }
}

export function publicProviderConfig(record: StoredProviderConfig): ProviderConfigRecord {
  return {
    id: record.id,
    name: record.name,
    preset: record.preset,
    baseUrl: record.baseUrl,
    model: record.model,
    hasApiKey: Boolean(record.encryptedKey),
    maskedKey: record.encryptedKey ? maskedKeyFor(record.encryptedKey) : null,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export interface CreateProviderConfigInput {
  name: string;
  preset: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

export interface UpdateProviderConfigInput {
  name?: string;
  preset?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
}

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("provider config name is required");
  return trimmed;
}

export async function createProviderConfig(
  store: EvalStore,
  input: CreateProviderConfigInput,
): Promise<StoredProviderConfig> {
  const name = cleanName(input.name);
  const preset = input.preset.trim();
  if (!preset) throw new Error("provider preset is required");
  const existing = await store.listProviderConfigs();
  if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`provider config already exists: ${name}`);
  }
  const now = new Date().toISOString();
  const record: StoredProviderConfig = {
    id: randomUUID(),
    name,
    preset,
    baseUrl: input.baseUrl?.trim() ?? "",
    model: input.model?.trim() ?? "",
    encryptedKey: input.apiKey ? encryptSecret(input.apiKey) : "",
    createdAt: now,
    updatedAt: now,
  };
  await store.saveProviderConfig(record);
  return record;
}

export async function updateProviderConfig(
  store: EvalStore,
  id: string,
  input: UpdateProviderConfigInput,
): Promise<StoredProviderConfig> {
  const existing = await store.getProviderConfig(id);
  if (!existing) throw new Error(`provider config not found: ${id}`);
  const name = input.name !== undefined ? cleanName(input.name) : existing.name;
  if (name.toLowerCase() !== existing.name.toLowerCase()) {
    const all = await store.listProviderConfigs();
    if (all.some((item) => item.id !== id && item.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`provider config already exists: ${name}`);
    }
  }
  const record: StoredProviderConfig = {
    ...existing,
    name,
    preset: input.preset?.trim() ? input.preset.trim() : existing.preset,
    baseUrl: input.baseUrl !== undefined ? input.baseUrl.trim() : existing.baseUrl,
    model: input.model !== undefined ? input.model.trim() : existing.model,
    encryptedKey: input.apiKey ? encryptSecret(input.apiKey) : existing.encryptedKey,
    updatedAt: new Date().toISOString(),
  };
  await store.saveProviderConfig(record);
  return record;
}

export async function resolveProviderCredentials(
  store: EvalStore,
  id: string,
): Promise<(StoredProviderConfig & { apiKey: string }) | undefined> {
  const record = await store.getProviderConfig(id);
  if (!record) return undefined;
  return { ...record, apiKey: record.encryptedKey ? decryptSecret(record.encryptedKey) : "" };
}

export interface VaultProviderModel {
  id: string;
  name?: string;
  free?: boolean;
  contextLength?: number;
}

/** List live models for a vault provider config using its stored key (server-side only). */
export async function fetchVaultProviderModels(
  store: EvalStore,
  configId: string,
): Promise<{ provider: string; models: VaultProviderModel[] }> {
  const resolved = await resolveProviderCredentials(store, configId);
  if (!resolved) throw new Error(`provider config not found: ${configId}`);
  const baseUrl = resolved.baseUrl.replace(/\/$/, "");
  if (!baseUrl) throw new Error(`provider config ${resolved.name} has no base URL`);
  const headers: Record<string, string> = {};
  let url: string;
  if (resolved.preset === "anthropic") {
    url = `${baseUrl}/v1/models`;
    if (resolved.apiKey) {
      headers["x-api-key"] = resolved.apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
  } else if (resolved.preset === "google") {
    url = `${baseUrl}/models?key=${encodeURIComponent(resolved.apiKey)}`;
  } else {
    url = `${baseUrl}/models`;
    if (resolved.apiKey) headers.authorization = `Bearer ${resolved.apiKey}`;
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`provider models request failed: HTTP ${response.status}`);
  const payload = (await response.json()) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> };
  const rows = resolved.preset === "google" ? (payload.models ?? []) : (payload.data ?? []);
  const models: VaultProviderModel[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    let id = typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name.replace(/^models\//, "") : "";
    if (!id || seen.has(id)) continue;
    if (resolved.preset === "openai" && /embedding|tts|whisper|dall-e|moderation|audio|realtime|transcribe/i.test(id)) continue;
    if (resolved.preset === "openrouter") {
      const supported = (row as Record<string, unknown>).supported_parameters;
      if (Array.isArray(supported) && !supported.includes("tools")) continue;
    }
    seen.add(id);
    const pricing = (row as Record<string, unknown>).pricing as Record<string, unknown> | undefined;
    const free = resolved.preset === "openrouter" && String(pricing?.prompt) === "0" && String(pricing?.completion) === "0";
    models.push({
      id,
      ...(typeof row.name === "string" && row.name !== id ? { name: row.name } : {}),
      ...(free ? { free: true } : {}),
      ...(typeof row.contextLength === "number" ? { contextLength: row.contextLength } : {}),
      ...(typeof headerContextLength(row) === "number" ? { contextLength: headerContextLength(row) } : {}),
    });
  }
  return { provider: resolved.preset, models };
}

function headerContextLength(row: Record<string, unknown>): number | undefined {
  return typeof row.context_length === "number" ? row.context_length : undefined;
}

/**
 * Web search credentials vault.
 *
 * Mirrors the agents platform: exactly three providers (Tavily, Brave, Exa),
 * one encrypted API key per provider stored evals-side, pushed to the target
 * server at deploy time via `PUT /v1/web-search`. Profiles only name the
 * provider; keys never appear in profiles or exports.
 */
export interface StoredWebSearchCredential {
  provider: WebSearchProviderId;
  encryptedKey: string;
  baseUrl: string;
  createdAt: string;
  updatedAt: string;
}

export const WEB_SEARCH_PROVIDER_PRESETS: Array<{ id: WebSearchProviderId; name: string; defaultBaseUrl: string }> = [
  { id: "tavily", name: "Tavily", defaultBaseUrl: "https://api.tavily.com" },
  { id: "brave", name: "Brave Search", defaultBaseUrl: "https://api.search.brave.com" },
  { id: "exa", name: "Exa", defaultBaseUrl: "https://api.exa.ai" },
];

export function isWebSearchProviderId(value: unknown): value is WebSearchProviderId {
  return WEB_SEARCH_PROVIDER_PRESETS.some((preset) => preset.id === value);
}

export function publicWebSearchCredential(record: StoredWebSearchCredential | undefined, provider: WebSearchProviderId): WebSearchCredentialRecord {
  return {
    provider,
    hasApiKey: Boolean(record?.encryptedKey),
    maskedKey: record?.encryptedKey ? maskedKeyFor(record.encryptedKey) : null,
    baseUrl: record?.baseUrl ?? "",
  };
}

export interface SaveWebSearchCredentialInput {
  apiKey?: string;
  baseUrl?: string;
}

export async function saveWebSearchCredential(
  store: EvalStore,
  provider: string,
  input: SaveWebSearchCredentialInput,
): Promise<StoredWebSearchCredential> {
  if (!isWebSearchProviderId(provider)) throw new Error(`unsupported web search provider: ${provider}`);
  const existing = await store.getWebSearchCredential(provider);
  const encryptedKey = input.apiKey ? encryptSecret(input.apiKey) : existing?.encryptedKey ?? "";
  if (!encryptedKey) throw new Error(`an API key is required for ${provider}`);
  const now = new Date().toISOString();
  const record: StoredWebSearchCredential = {
    provider,
    encryptedKey,
    baseUrl: input.baseUrl !== undefined ? input.baseUrl.trim() : existing?.baseUrl ?? "",
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await store.saveWebSearchCredential(record);
  return record;
}

export async function resolveWebSearchCredential(
  store: EvalStore,
  provider: string,
): Promise<{ provider: WebSearchProviderId; apiKey: string; baseUrl: string } | undefined> {
  if (!isWebSearchProviderId(provider)) return undefined;
  const record = await store.getWebSearchCredential(provider);
  if (!record?.encryptedKey) return undefined;
  return { provider, apiKey: decryptSecret(record.encryptedKey), baseUrl: record.baseUrl };
}

export interface WebSearchTestResult {
  ok: boolean;
  provider: WebSearchProviderId;
  resultCount: number;
  latencyMs: number;
}

function countResults(payload: unknown, provider: WebSearchProviderId): number {
  const root = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  if (provider === "brave") {
    const web = root.web && typeof root.web === "object" ? root.web as Record<string, unknown> : {};
    return Array.isArray(web.results) ? web.results.length : 0;
  }
  return Array.isArray(root.results) ? root.results.length : 0;
}

/**
 * Test a web search provider key directly against the provider API (mirrors
 * the agents platform provider test calls). Runs evals-side, so it works from
 * the Settings form before saving and with no agent server connected.
 */
export async function testWebSearchProvider(
  provider: string,
  apiKey: string,
  baseUrl?: string,
): Promise<WebSearchTestResult> {
  if (!isWebSearchProviderId(provider)) throw new Error(`unsupported web search provider: ${provider}`);
  if (!apiKey.trim()) throw new Error(`an API key is required to test ${provider}`);
  const preset = WEB_SEARCH_PROVIDER_PRESETS.find((item) => item.id === provider)!;
  const base = (baseUrl?.trim() || preset.defaultBaseUrl).replace(/\/+$/, "");
  const started = Date.now();
  let url: string;
  let init: RequestInit;
  if (provider === "tavily") {
    url = `${base}/search`;
    init = {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: "Kasitek", search_depth: "basic", include_answer: false, max_results: 1 }),
    };
  } else if (provider === "brave") {
    url = `${base}/res/v1/web/search?q=Kasitek&count=1`;
    init = { headers: { accept: "application/json", "x-subscription-token": apiKey } };
  } else {
    url = `${base}/search`;
    init = {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query: "Kasitek", type: "auto", numResults: 1, contents: { highlights: true } }),
    };
  }
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(`${preset.name} unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = await response.text();
  if (!response.ok) {
    let detail = "";
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const message = parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>).message
        : parsed.message ?? parsed.error;
      detail = typeof message === "string" ? `: ${message}` : "";
    } catch {
      detail = text.trim() ? `: ${text.trim().slice(0, 160)}` : "";
    }
    throw new Error(`${preset.name} rejected the test request (HTTP ${response.status})${detail}`);
  }
  let payload: unknown = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = {};
  }
  return { ok: true, provider, resultCount: countResults(payload, provider), latencyMs: Date.now() - started };
}
