import type {
  EnvironmentHandle,
  EnvironmentOutcome,
  EnvironmentPrepareContext,
  EnvironmentProvider,
  EnvironmentSpec,
} from "@kasitek/evals-contracts";

export class NoneEnvironmentProvider implements EnvironmentProvider {
  readonly kind = "none" as const;

  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    return {
      id: `none:${context.taskId}:${context.trial}`,
      provider: this.kind,
      env: {},
      async snapshot(): Promise<EnvironmentOutcome> {
        return { state: {}, sideEffects: [] };
      },
      async teardown(): Promise<void> {},
    };
  }
}

export function noneSpec(): EnvironmentSpec {
  return { kind: "none" };
}
