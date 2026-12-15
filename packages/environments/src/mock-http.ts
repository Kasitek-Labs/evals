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
import { ServerTeardown, closeOnAbort } from "./server-teardown.js";

interface MockRouteResponse {
  status?: number;
  headers?: Record<string, string>;
  body?: JsonValue;
  statePatch?: JsonObject;
}

interface MockRoute extends MockRouteResponse {
  method?: string;
  path: string;
  /** Deterministic response sequence consumed in order (EVL-10). */
  responses?: MockRouteResponse[];
}

interface MockHttpSeed {
  routes?: MockRoute[];
  state?: JsonObject;
}

interface UnexpectedCall {
  method: string;
  path: string;
  body?: JsonValue;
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
    // Per-trial fixture state: deep-cloned so concurrent trials sharing one
    // seed object can never observe each other's mutations (EVL-10).
    const routes: MockRoute[] = structuredClone(seed.routes ?? []);
    const state: JsonObject = structuredClone(seed.state ?? {});
    const sequenceCursors = new Map<MockRoute, number>();
    const sideEffects: SideEffect[] = [];
    const unexpectedCalls: UnexpectedCall[] = [];
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const method = (request.method ?? "GET").toUpperCase();
      const requestBody = await bodyOf(request);
      const route = routes.find((candidate) =>
        (candidate.method ?? "GET").toUpperCase() === method && candidate.path === url.pathname,
      );
      let matched: MockRouteResponse | undefined;
      let exhausted = false;
      if (route) {
        if (route.responses?.length) {
          const cursor = sequenceCursors.get(route) ?? 0;
          matched = route.responses[cursor];
          if (matched) sequenceCursors.set(route, cursor + 1);
          else exhausted = true;
        } else {
          matched = route;
        }
      }
      if (!matched) {
        // Fail closed: unmatched calls are reported exactly and never
        // forwarded anywhere (this server serves fixtures only).
        const reason = exhausted ? "sequence_exhausted" : "no_route";
        const body = { error: "unexpected_call", reason, method, path: url.pathname };
        unexpectedCalls.push({
          method,
          path: url.pathname,
          ...(requestBody !== undefined ? { body: structuredClone(requestBody) } : {}),
        });
        sideEffects.push({
          kind: "http",
          target: url.pathname,
          method,
          arguments: { ...(requestBody !== undefined ? { body: requestBody } : {}) },
          result: body,
          at: new Date().toISOString(),
          unexpected: true,
          committed: false,
        });
        send(response, 404, body);
        return;
      }
      if (matched.statePatch) Object.assign(state, structuredClone(matched.statePatch));
      const resultBody: JsonValue = structuredClone(matched.body ?? {});
      sideEffects.push({
        kind: "http",
        target: url.pathname,
        method,
        arguments: { ...(requestBody !== undefined ? { body: requestBody } : {}) },
        result: structuredClone(resultBody),
        at: new Date().toISOString(),
        committed: true,
      });
      send(response, matched.status ?? 200, resultBody, matched.headers);
    });
    const teardown = new ServerTeardown(server);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      await teardown.teardown().catch(() => undefined);
      throw error;
    }
    closeOnAbort(context.signal, teardown);
    if (context.signal?.aborted) {
      await teardown.teardown().catch(() => undefined);
      throw new Error("environment preparation aborted");
    }
    const port = (server.address() as AddressInfo).port;
    return {
      id: `mock-http:${context.taskId}:${context.trial}`,
      provider: this.kind,
      baseUrl: `http://127.0.0.1:${port}`,
      env: { EVALS_ENV_BASE_URL: `http://127.0.0.1:${port}` },
      async snapshot(): Promise<EnvironmentOutcome> {
        return {
          state: {
            ...structuredClone(state),
            requestCount: sideEffects.length,
            unexpectedCallCount: unexpectedCalls.length,
            unexpectedCalls: structuredClone(unexpectedCalls) as unknown as JsonValue,
          },
          sideEffects: structuredClone(sideEffects),
        };
      },
      async teardown(): Promise<void> {
        await teardown.teardown();
      },
    };
  }
}
