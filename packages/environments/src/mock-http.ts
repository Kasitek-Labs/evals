import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  EnvironmentHandle,
  EnvironmentOutcome,
  EnvironmentPrepareContext,
  EnvironmentProvider,
  JsonObject,
  JsonValue,
  SideEffect,
} from "@kasitek/evals-contracts";

interface MockRoute {
  method?: string;
  path: string;
  status?: number;
  headers?: Record<string, string>;
  body?: JsonValue;
  statePatch?: JsonObject;
}

interface MockHttpSeed {
  routes?: MockRoute[];
  state?: JsonObject;
}

async function bodyOf(request: IncomingMessage): Promise<JsonValue | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as JsonValue;
  } catch {
    return text;
  }
}

function send(response: ServerResponse, status: number, body: JsonValue, headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  response.end(JSON.stringify(body));
}

export class MockHttpEnvironmentProvider implements EnvironmentProvider {
  readonly kind = "mock-http" as const;

  async prepare(context: EnvironmentPrepareContext): Promise<EnvironmentHandle> {
    const seed = (context.environment.seed ?? {}) as MockHttpSeed;
    const routes = seed.routes ?? [];
    const state: JsonObject = { ...(seed.state ?? {}) };
    const sideEffects: SideEffect[] = [];
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const requestBody = await bodyOf(request);
      const route = routes.find((candidate) =>
        (candidate.method ?? "GET").toUpperCase() === (request.method ?? "GET").toUpperCase() &&
        candidate.path === url.pathname,
      );
      const result = route
        ? { status: route.status ?? 200, body: route.body ?? {} }
        : { status: 404, body: { error: "not_found", path: url.pathname } };
      if (route?.statePatch) Object.assign(state, route.statePatch);
      sideEffects.push({
        kind: "http",
        target: url.pathname,
        method: request.method ?? "GET",
        arguments: { ...(requestBody !== undefined ? { body: requestBody } : {}) },
        result: result.body,
        at: new Date().toISOString(),
      });
      send(response, result.status, result.body, route?.headers);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const port = (server.address() as AddressInfo).port;
    return {
      id: `mock-http:${context.taskId}:${context.trial}`,
      provider: this.kind,
      baseUrl: `http://127.0.0.1:${port}`,
      env: { EVALS_ENV_BASE_URL: `http://127.0.0.1:${port}` },
      async snapshot(): Promise<EnvironmentOutcome> {
        return {
          state: { ...state, requestCount: sideEffects.length },
          sideEffects,
        };
      },
      async teardown(): Promise<void> {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
}
