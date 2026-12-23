import type { EnvironmentSpec, TargetConfig } from "./index.js";

/** Execution modes are enforced contracts, not labels (EVL-09). */
export type ExecutionMode = "mock" | "replay" | "sandbox" | "live";

export type TargetTransport = "fixture" | "process" | "http" | "agent-server";

export type EffectClass =
  | "read"
  | "write"
  | "destructive"
  | "external"
  | "financial"
  | "admin";

const KNOWN_EFFECTS: readonly EffectClass[] = [
  "read",
  "write",
  "destructive",
  "external",
  "financial",
  "admin",
];

export interface HostTargetPolicy {
  /** Permitted derived transports. Omit to permit any known transport. */
  transports?: TargetTransport[];
  /** Whether imported process targets are allowed at all. */
  allowProcessTargets?: boolean;
  /** Whether arbitrary base URLs are allowed. False requires origin allowlist. */
  allowArbitraryUrls?: boolean;
  allowedBaseUrlOrigins?: string[];
  /** Effect classes this host permits. Omit to permit known effects. */
  effectClasses?: EffectClass[];
  /**
   * Managed allowlist of approved target ids. When present (even empty),
   * only listed target ids may run. Standalone local policy omits it.
   */
  approvedTargetIds?: string[];
  /** Approved destination bindings (agent:<id>, origin:<url>, command:<cmd>). */
  destinationBindings?: string[];
}

export interface HostPolicy {
  name: string;
  modes: ExecutionMode[];
  targets: HostTargetPolicy;
}

/** Standalone local host: CLI process and HTTP targets remain usable. */
export const LOCAL_HOST_POLICY: HostPolicy = {
  name: "local",
  modes: ["mock", "replay", "sandbox"],
  targets: {
    allowProcessTargets: true,
    allowArbitraryUrls: true,
    effectClasses: ["read", "write", "destructive", "external"],
  },
};

export interface ManagedHostPolicyOptions {
  approvedTargetIds?: string[];
  allowedBaseUrlOrigins?: string[];
  destinationBindings?: string[];
  effectClasses?: EffectClass[];
  modes?: ExecutionMode[];
}

/** Managed host: only approved target descriptors, destinations and modes. */
export function managedHostPolicy(options: ManagedHostPolicyOptions = {}): HostPolicy {
  return {
    name: "managed",
    modes: options.modes ?? ["mock", "replay"],
    targets: {
      transports: ["fixture", "http", "agent-server"],
      allowProcessTargets: false,
      allowArbitraryUrls: false,
      allowedBaseUrlOrigins: options.allowedBaseUrlOrigins ?? [],
      approvedTargetIds: options.approvedTargetIds ?? [],
      ...(options.destinationBindings ? { destinationBindings: options.destinationBindings } : {}),
      effectClasses: options.effectClasses ?? ["read", "write"],
    },
  };
}

export function transportForAdapter(adapter: TargetConfig["adapter"]): TargetTransport {
  switch (adapter) {
    case "fixture":
      return "fixture";
    case "cli-process":
    case "codex":
    case "opencode":
      return "process";
    case "agent-server":
      return "agent-server";
    case "http-json":
    case "model-direct":
      return "http";
    default:
      return "http";
  }
}

export function defaultModeForTarget(target: TargetConfig): ExecutionMode {
  return target.adapter === "fixture" ? "mock" : "sandbox";
}

export function destinationBindingForTarget(target: TargetConfig): string {
  if (target.destinationBinding) return target.destinationBinding;
  if (target.adapter === "agent-server") {
    return target.agentId ? `agent:${target.agentId}` : "agent-server";
  }
  if (target.adapter === "cli-process") {
    return `command:${target.command ?? ""}`;
  }
  if (target.adapter === "codex" || target.adapter === "opencode") {
    return `command:${target.command ?? target.adapter}`;
  }
  if (target.baseUrl) {
    try {
      return `origin:${new URL(target.baseUrl).origin}`;
    } catch {
      return "origin:invalid";
    }
  }
  return target.adapter;
}

export interface HostPolicyBlocker {
  path: string;
  code: string;
  message: string;
  remedy?: string;
}

export interface HostPolicyValidation {
  admitted: boolean;
  mode: ExecutionMode;
  transport: TargetTransport;
  blockers: HostPolicyBlocker[];
}

/**
 * Validate an imported target descriptor (and optional environment spec)
 * against host policy before anything is prepared or invoked. Pure: tool
 * callers turn blockers into admission failures with zero outbound calls.
 */
export function validateAgainstHostPolicy(input: {
  target: TargetConfig;
  environment?: EnvironmentSpec;
  policy: HostPolicy;
}): HostPolicyValidation {
  const { target, environment, policy } = input;
  const blockers: HostPolicyBlocker[] = [];
  const transport = transportForAdapter(target.adapter);
  const mode: ExecutionMode = target.mode ?? defaultModeForTarget(target);
  const effects = [
    ...(target.effectClasses ?? []),
    ...(environment?.effectClasses ?? []),
  ];

  for (const effect of effects as string[]) {
    if (!(KNOWN_EFFECTS as readonly string[]).includes(effect)) {
      blockers.push({
        path: "/effectClasses",
        code: "UNKNOWN_EFFECT",
        message: `unknown effect class "${effect}" cannot be classified by this host`,
        remedy: "Declare only known effect classes (read, write, destructive, external, financial, admin).",
      });
    }
  }
  if (!policy.modes.includes(mode)) {
    blockers.push({
      path: "/mode",
      code: "MODE_NOT_PERMITTED",
      message: `mode "${mode}" is not permitted by host policy "${policy.name}" (allowed: ${policy.modes.join(", ")})`,
      remedy: "Run under a host that permits this mode, or change the target descriptor to a permitted mode.",
    });
  }
  if (environment?.mode && environment.mode !== mode) {
    blockers.push({
      path: "/environment/mode",
      code: "MODE_MISMATCH",
      message: `environment mode "${environment.mode}" differs from target mode "${mode}"; changing mode requires a new plan`,
      remedy: "Align the environment and target modes, then recompile the plan.",
    });
  }
  if (mode === "live" && effects.some((effect) => effect !== "read")) {
    blockers.push({
      path: "/effectClasses",
      code: "LIVE_WRITE_FORBIDDEN",
      message: "live mode permits read-only probes only; declared write effects are forbidden",
      remedy: "Use mock, replay or sandbox mode for any write effect.",
    });
  }

  const targetPolicy = policy.targets;
  if (targetPolicy.approvedTargetIds !== undefined && !targetPolicy.approvedTargetIds.includes(target.id)) {
    blockers.push({
      path: "/id",
      code: "TARGET_NOT_APPROVED",
      message: `target "${target.id}" is not on this host's approved descriptor allowlist`,
      remedy: "Approve this target descriptor with the host administrator, or use an approved target.",
    });
  }
  if (transport === "process" && targetPolicy.allowProcessTargets === false) {
    blockers.push({
      path: "/adapter",
      code: "PROCESS_TARGET_DENIED",
      message: "imported process targets are not permitted by this host",
      remedy: "Use an HTTP, agent-server or fixture target descriptor instead.",
    });
  }
  if (targetPolicy.transports && !targetPolicy.transports.includes(transport)) {
    blockers.push({
      path: "/adapter",
      code: "TRANSPORT_NOT_PERMITTED",
      message: `transport "${transport}" is not permitted by host policy "${policy.name}"`,
      remedy: "Use a permitted transport for this host.",
    });
  }
  if (target.transports?.length && !target.transports.includes(transport)) {
    blockers.push({
      path: "/transports",
      code: "TRANSPORT_MISMATCH",
      message: `declared transports do not include the "${transport}" transport implied by adapter "${target.adapter}"`,
      remedy: "Fix the target descriptor so declared transports match its adapter.",
    });
  }
  if (targetPolicy.effectClasses) {
    for (const effect of effects) {
      if ((KNOWN_EFFECTS as readonly string[]).includes(effect) && !targetPolicy.effectClasses.includes(effect)) {
        blockers.push({
          path: "/effectClasses",
          code: "EFFECT_NOT_PERMITTED",
          message: `effect "${effect}" is not permitted by host policy "${policy.name}"`,
          remedy: "Remove the effect from the descriptor or run under a host that permits it.",
        });
      }
    }
  }

  if (targetPolicy.allowArbitraryUrls === false && target.baseUrl) {
    let origin: string | undefined;
    try {
      origin = new URL(target.baseUrl).origin;
    } catch {
      origin = undefined;
    }
    if (!origin || !(targetPolicy.allowedBaseUrlOrigins ?? []).includes(origin)) {
      blockers.push({
        path: "/baseUrl",
        code: "DESTINATION_NOT_APPROVED",
        message: `destination origin "${origin ?? target.baseUrl}" is not approved by this host`,
        remedy: "Use an approved destination origin, or have the host administrator allowlist this origin.",
      });
    }
  }
  if (targetPolicy.destinationBindings) {
    const binding = destinationBindingForTarget(target);
    if (!targetPolicy.destinationBindings.includes(binding)) {
      blockers.push({
        path: "/destinationBinding",
        code: "DESTINATION_NOT_APPROVED",
        message: `destination binding "${binding}" is not approved by this host`,
        remedy: "Use an approved destination binding for this host.",
      });
    }
  }

  return { admitted: blockers.length === 0, mode, transport, blockers };
}
