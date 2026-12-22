import type { TargetAdapter, TargetConfig } from "@kasitek/evals-contracts";
import { FixtureTargetAdapter } from "./fixture.js";
import { HttpJsonTargetAdapter } from "./http-json.js";
import { AgentServerTargetAdapter } from "./agent-server.js";
import { CliProcessTargetAdapter } from "./cli-process.js";
import { ModelDirectTargetAdapter } from "./model-direct.js";
import { RuntimeCliTargetAdapter } from "./runtime-target.js";

export * from "./config.js";
export * from "./fixture.js";
export * from "./http-json.js";
export * from "./agent-server.js";
export * from "./agent-memory.js";
export * from "./cli-process.js";
export * from "./model-direct.js";
export * from "./judge.js";
export * from "./template.js";
export * from "./trajectory.js";
export * from "./runtime-adapters.js";
export * from "./runtime-target.js";
export * from "./agno-agentos.js";

export type TargetFactory = (config: TargetConfig) => TargetAdapter;

export class TargetRegistry {
  private readonly factories = new Map<string, TargetFactory>();

  register(kind: string, factory: TargetFactory): this {
    this.factories.set(kind, factory);
    return this;
  }

  create(config: TargetConfig): TargetAdapter {
    const factory = this.factories.get(config.adapter);
    if (!factory) throw new Error(`No target adapter registered for ${config.adapter}`);
    return factory(config);
  }
}

export function createTargetRegistry(): TargetRegistry {
  return new TargetRegistry()
    .register("fixture", (config) => new FixtureTargetAdapter(config))
    .register("http-json", (config) => new HttpJsonTargetAdapter(config))
    .register("agent-server", (config) => new AgentServerTargetAdapter(config))
    .register("cli-process", (config) => new CliProcessTargetAdapter(config))
    .register("model-direct", (config) => new ModelDirectTargetAdapter(config))
    .register("codex", (config) => new RuntimeCliTargetAdapter(config))
    .register("opencode", (config) => new RuntimeCliTargetAdapter(config));
}
export * from "./opencode-native.js";
export * from "./codex-native.js";
export * from "./external-atif.js";
