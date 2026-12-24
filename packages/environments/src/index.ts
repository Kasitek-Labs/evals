import type {
  EnvironmentHandle,
  EnvironmentPrepareContext,
  EnvironmentProvider,
} from "@kasitek/evals-contracts";
import { NoneEnvironmentProvider } from "./none.js";
import { TempDirEnvironmentProvider } from "./temp-dir.js";
import { MockHttpEnvironmentProvider } from "./mock-http.js";
import { MockMcpEnvironmentProvider } from "./mock-mcp.js";

export * from "./none.js";
export * from "./temp-dir.js";
export * from "./mock-http.js";
export * from "./mock-mcp.js";
export * from "./synthetic-linear.js";

export class EnvironmentRegistry {
  private readonly providers = new Map<string, EnvironmentProvider>();

  register(provider: EnvironmentProvider): this {
    this.providers.set(provider.kind, provider);
    return this;
  }

  get(kind: string): EnvironmentProvider | undefined {
    return this.providers.get(kind);
  }

  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    const provider = this.providers.get(context.environment.kind);
    if (!provider) throw new Error(`No environment provider registered for ${context.environment.kind}`);
    return provider.prepare(context);
  }
}

export function createEnvironmentRegistry(): EnvironmentRegistry {
  return new EnvironmentRegistry()
    .register(new NoneEnvironmentProvider())
    .register(new TempDirEnvironmentProvider())
    .register(new MockHttpEnvironmentProvider())
    .register(new MockMcpEnvironmentProvider());
}
