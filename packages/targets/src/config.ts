import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parseDocument } from "yaml";
import { targetConfigSchema, type TargetConfig } from "@kasitek/evals-contracts";

const MAX_TARGET_BYTES = 500_000;
const ajv = new Ajv2020({ allErrors: true, strict: false });
const validateSchema = ajv.compile(targetConfigSchema as object);

export class TargetConfigError extends Error {
  constructor(message: string, readonly issues: string[] = []) {
    super(message);
    this.name = "TargetConfigError";
  }
}

function interpolate(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, name: string) => {
      const replacement = env[name];
      if (replacement === undefined) throw new TargetConfigError(`Environment variable ${name} is not set`);
      return replacement;
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolate(item, env)]));
  }
  return value;
}

export function validateTargetConfig(raw: unknown): TargetConfig {
  if (!validateSchema(raw)) {
    throw new TargetConfigError(
      "Target config failed schema validation",
      (validateSchema.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message ?? "invalid"}`),
    );
  }
  const config = raw as TargetConfig;
  if (["kasitek-server", "http-json", "model-direct"].includes(config.adapter) && !config.baseUrl) {
    throw new TargetConfigError(`${config.adapter} requires baseUrl`);
  }
  if (config.adapter === "kasitek-server" && !config.apiKey) {
    throw new TargetConfigError("kasitek-server requires apiKey");
  }
  if (config.adapter === "kasitek-server" && !config.agentId) {
    throw new TargetConfigError("kasitek-server requires agentId");
  }
  if (config.adapter === "cli-process" && !config.command) {
    throw new TargetConfigError("cli-process requires command");
  }
  if (config.adapter === "model-direct" && (!config.model || !config.provider)) {
    throw new TargetConfigError("model-direct requires model and provider");
  }
  return config;
}

export function parseTargetText(
  text: string,
  format: "json" | "yaml",
  env: NodeJS.ProcessEnv = process.env,
): TargetConfig {
  if (Buffer.byteLength(text, "utf8") > MAX_TARGET_BYTES) {
    throw new TargetConfigError(`Target config must be at most ${MAX_TARGET_BYTES} bytes`);
  }
  let raw: unknown;
  if (format === "json") {
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    } catch (error) {
      throw new TargetConfigError(`Target config is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    const doc = parseDocument(text.replace(/^\uFEFF/, ""), { uniqueKeys: true, prettyErrors: true });
    if (doc.errors.length > 0) {
      throw new TargetConfigError("Target config is not valid YAML", doc.errors.map((error) => error.message));
    }
    if (doc.warnings.some((warning) => /unresolved tag|custom tag/i.test(warning.message))) {
      throw new TargetConfigError("YAML custom tags are not allowed");
    }
    raw = doc.toJS({ maxAliasCount: 50 });
  }
  return validateTargetConfig(interpolate(raw, env));
}

export async function loadTargetConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TargetConfig> {
  const extension = extname(path).toLowerCase();
  if (![".json", ".yaml", ".yml"].includes(extension)) {
    throw new TargetConfigError("Target config must be .json, .yaml, or .yml");
  }
  return parseTargetText(
    await readFile(path, "utf8"),
    extension === ".json" ? "json" : "yaml",
    env,
  );
}

export function redactTargetConfig(config: TargetConfig): TargetConfig {
  const secretKeys = new Set(["authorization", "x-api-key", "cookie", "set-cookie"]);
  const headers = Object.fromEntries(
    Object.entries(config.headers ?? {}).map(([key, value]) => [
      key,
      secretKeys.has(key.toLowerCase()) ? "[REDACTED]" : value,
    ]),
  );
  const secrets = Object.fromEntries(Object.keys(config.secrets ?? {}).map((key) => [key, "[REDACTED]"]));
  const env = Object.fromEntries(
    Object.entries(config.env ?? {}).map(([key, value]) => [
      key,
      /TOKEN|KEY|SECRET|PASSWORD|COOKIE/i.test(key) ? "[REDACTED]" : value,
    ]),
  );
  return {
    ...config,
    ...(config.apiKey ? { apiKey: "[REDACTED]" } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}
