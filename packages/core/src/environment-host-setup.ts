import type {
  EnvironmentHostAdapter,
  EvaluationEnvironmentHostBinding,
  EvaluationHostCapability,
} from "@kasitek/evals-contracts";
import { ConnectedEnvironmentHostAdapter } from "./connected-environment-adapter.js";
import { EnvironmentHostManager } from "./environment-host.js";
import { LocalContainerHostAdapter } from "./local-container-adapter.js";
import { DaytonaSandboxHostAdapter, type DaytonaSandboxAdapterOptions } from "./daytona-sandbox-adapter.js";
import type { EvalStore } from "./store/types.js";

/**
 * Build the built-in host adapters from host-local capabilities and bindings.
 * Capabilities/bindings are already host-local (never portable plan data). The
 * helper never provisions anything by itself; it only wires adapters for the
 * explicit lifecycle managers.
 */
export function createBuiltInEnvironmentHostAdapters(input: {
  store: EvalStore;
  workspaceId: string;
  actor: string;
  capabilities: EvaluationHostCapability[];
  bindings: EvaluationEnvironmentHostBinding[];
  containerCommand?: string;
  allowUnapprovedLocalBuild?: boolean;
  /** Non-secret runtime env overrides passed to provisioned local runtimes. */
  runtimeEnv?: Record<string, string>;
  /** Cloud sandbox driver configuration (or DAYTONA_API_KEY in the host environment). */
  daytona?: DaytonaSandboxAdapterOptions;
}): EnvironmentHostAdapter[] {
  const scoped = input.capabilities.filter((capability) => !capability.workspaceId || capability.workspaceId === input.workspaceId);
  const approvedConnections = [...new Set(scoped.flatMap((capability) => capability.approvedConnections ?? []))].sort();
  const supportedAdapters = [...new Set(scoped.flatMap((capability) => capability.adapters))];
  const agentIds: Record<string, string> = {};
  for (const binding of input.bindings) {
    if (!binding.agentId) continue;
    agentIds[binding.environmentId] = binding.agentId;
    if (binding.connectionRef) agentIds[binding.connectionRef] = binding.agentId;
  }
  const connected = new ConnectedEnvironmentHostAdapter({
    store: input.store,
    workspaceId: input.workspaceId,
    actor: { workspaceId: input.workspaceId, actor: input.actor, permissions: ["use"] },
    approvedConnections,
    ...(Object.keys(agentIds).length ? { agentIds } : {}),
    ...(supportedAdapters.length ? { adapters: supportedAdapters.filter((id) => id !== "codex" && id !== "opencode") } : {}),
  });
  const localCapabilities = scoped.filter((capability) => capability.lifecycles.includes("ephemeral"));
  const approvedImages = [...new Set(localCapabilities.flatMap((capability) => capability.approvedImages ?? []))].sort();
  const approvedRuntimeRefs = [...new Set(localCapabilities.flatMap((capability) => capability.approvedRuntimeRefs ?? []))].sort();
  const postgresConfigs = localCapabilities.filter((capability) => capability.postgresImageDigest);
  if (postgresConfigs.length > 1) {
    const digests = [...new Set(postgresConfigs.map((capability) => capability.postgresImageDigest))];
    if (digests.length > 1) {
      throw new Error("multiple local ephemeral host capabilities declare different postgresImageDigest values; keep one approved Postgres digest per host");
    }
  }
  const postgresImageDigest = postgresConfigs[0]?.postgresImageDigest;
  const postgresImage = postgresConfigs[0]?.postgresImage;
  const maxConcurrency = localCapabilities
    .map((capability) => capability.maxConcurrency)
    .filter((value): value is number => value !== undefined);
  const local = new LocalContainerHostAdapter({
    ...(input.containerCommand ? { command: input.containerCommand } : {}),
    approvedImages,
    approvedRuntimeRefs,
    ...(postgresImage ? { postgresImage } : {}),
    ...(postgresImageDigest ? { postgresImageDigest } : {}),
    ...(localCapabilities[0]?.runnerId ? { runnerId: localCapabilities[0].runnerId } : {}),
    adapters: ["nexus-agent-server"],
    ...(maxConcurrency.length ? { maxConcurrency: Math.max(...maxConcurrency) } : {}),
    ...(input.allowUnapprovedLocalBuild ? { allowUnapprovedLocalBuild: true } : {}),
    ...(input.runtimeEnv ? { runtimeEnv: input.runtimeEnv } : {}),
  });
  const adapters: EnvironmentHostAdapter[] = [connected, local];
  const daytonaOptions = input.daytona ?? (
    process.env.DAYTONA_API_KEY?.trim()
      ? {
          apiKey: process.env.DAYTONA_API_KEY.trim(),
          ...(process.env.DAYTONA_API_URL?.trim() ? { apiBaseUrl: process.env.DAYTONA_API_URL.trim() } : {}),
          ...(process.env.DAYTONA_TOOLBOX_URL?.trim() ? { toolboxBaseUrl: process.env.DAYTONA_TOOLBOX_URL.trim() } : {}),
          ...(process.env.DAYTONA_SNAPSHOT?.trim() ? { snapshot: process.env.DAYTONA_SNAPSHOT.trim() } : {}),
          ...(process.env.DAYTONA_ORGANIZATION_ID?.trim() ? { organizationId: process.env.DAYTONA_ORGANIZATION_ID.trim() } : {}),
        }
      : undefined
  );
  if (daytonaOptions) {
    adapters.push(new DaytonaSandboxHostAdapter(daytonaOptions));
  }
  return adapters;
}

export function createBuiltInEnvironmentHostManager(input: {
  store: EvalStore;
  workspaceId: string;
  actor: string;
  capabilities: EvaluationHostCapability[];
  bindings: EvaluationEnvironmentHostBinding[];
  runnerId?: string;
  containerCommand?: string;
  allowUnapprovedLocalBuild?: boolean;
  runtimeEnv?: Record<string, string>;
  daytona?: DaytonaSandboxAdapterOptions;
  now?: () => string;
}): EnvironmentHostManager {
  const adapters = createBuiltInEnvironmentHostAdapters(input);
  return new EnvironmentHostManager({
    store: input.store,
    adapters,
    workspaceId: input.workspaceId,
    owner: input.actor,
    ...(input.runnerId ? { runnerId: input.runnerId } : {}),
    ...(input.now ? { now: input.now } : {}),
  });
}
