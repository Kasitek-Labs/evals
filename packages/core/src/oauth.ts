import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { connectAgentServer, type AgentConnection } from "./connections.js";
import { normalizeAgentServerUrl, type AgentSummary } from "./agent-server.js";

export interface OAuthTokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}

export interface OAuthFlow {
  authUrl: string;
  redirectUri: string;
  complete: Promise<{ connection: AgentConnection; agents: AgentSummary[] }>;
  close: () => void;
}

const DEFAULT_SCOPES = [
  "agents:read",
  "agents:write",
  "tools:read",
  "tools:write",
  "knowledge:read",
  "knowledge:write",
  "sessions:write",
  "runs:read",
  "approvals:write",
];

function base64url(value: Buffer): string {
  return value.toString("base64url");
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function oauthAuthorizationUrl(input: {
  baseUrl: string;
  redirectUri: string;
  state: string;
  challenge: string;
  scopes?: string[];
}): string {
  const url = new URL("/ui/oauth/authorize", normalizeAgentServerUrl(input.baseUrl));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", "kasitek-evals");
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", (input.scopes ?? DEFAULT_SCOPES).join(" "));
  return url.toString();
}

export async function exchangeOAuthCode(input: {
  baseUrl: string;
  code: string;
  verifier: string;
  redirectUri: string;
}): Promise<OAuthTokenResponse> {
  const response = await fetch(new URL("/oauth/token", normalizeAgentServerUrl(input.baseUrl)), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: "kasitek-evals",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.verifier,
    }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "error" in payload ? String((payload as { error?: unknown }).error) : `HTTP ${response.status}`;
    throw new Error(`OAuth token exchange failed: ${message}`);
  }
  const value = payload as Record<string, unknown>;
  if (typeof value.access_token !== "string") throw new Error("OAuth token response did not include access_token");
  return {
    access_token: value.access_token,
    token_type: "Bearer",
    expires_in: Number(value.expires_in ?? 0),
    scope: String(value.scope ?? ""),
  };
}

export async function revokeOAuthToken(baseUrl: string, token: string): Promise<void> {
  await fetch(new URL("/oauth/revoke", normalizeAgentServerUrl(baseUrl)), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  }).catch(() => undefined);
}

function browserCommand(url: string): { command: string; args: string[] } {
  if (process.platform === "darwin") return { command: "open", args: [url] };
  if (process.platform === "win32") return { command: "cmd", args: ["/c", "start", "", url] };
  return { command: "xdg-open", args: [url] };
}

export function openBrowser(url: string): void {
  try {
    const { command, args } = browserCommand(url);
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The caller still gets the authorization URL.
  }
}

export async function startOAuthConnection(options: {
  baseUrl: string;
  label?: string;
  connectionsPath?: string;
  openBrowser?: boolean;
  timeoutMs?: number;
  scopes?: string[];
}): Promise<OAuthFlow> {
  const { verifier, challenge } = createPkcePair();
  const state = base64url(randomBytes(24));
  const timeoutMs = options.timeoutMs ?? 5 * 60_000;
  let resolveComplete!: (value: { connection: AgentConnection; agents: AgentSummary[] }) => void;
  let rejectComplete!: (error: Error) => void;
  const complete = new Promise<{ connection: AgentConnection; agents: AgentSummary[] }>((resolve, reject) => {
    resolveComplete = resolve;
    rejectComplete = reject;
  });
  let origin = "";
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/oauth/callback") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    try {
      if (url.searchParams.get("state") !== state) throw new Error("OAuth state did not match");
      const error = url.searchParams.get("error");
      if (error) throw new Error(`OAuth authorization failed: ${error}`);
      const code = url.searchParams.get("code");
      if (!code) throw new Error("OAuth callback did not include a code");
      const token = await exchangeOAuthCode({ baseUrl: options.baseUrl, code, verifier, redirectUri: `${origin}/oauth/callback` });
      const result = await connectAgentServer({
        baseUrl: options.baseUrl,
        apiKey: token.access_token,
        authType: "oauth",
        ...(options.label ? { label: options.label } : {}),
        ...(options.connectionsPath ? { path: options.connectionsPath } : {}),
      });
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><html><body style=\"font:15px system-ui;padding:40px\"><h1>Connected</h1><p>KasiTek Evals is authorized. You can close this window.</p></body></html>");
      resolveComplete(result);
    } catch (error) {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html><body style="font:15px system-ui;padding:40px"><h1>Connection failed</h1><p>${String(error instanceof Error ? error.message : error).replace(/</g, "&lt;")}</p></body></html>`);
      rejectComplete(error instanceof Error ? error : new Error(String(error)));
    } finally {
      server.close();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("could not start OAuth callback listener");
  }
  origin = `http://127.0.0.1:${address.port}`;
  const redirectUri = `${origin}/oauth/callback`;
  const authUrl = oauthAuthorizationUrl({
    baseUrl: options.baseUrl,
    redirectUri,
    state,
    challenge,
    ...(options.scopes ? { scopes: options.scopes } : {}),
  });
  const timer = setTimeout(() => {
    server.close();
    rejectComplete(new Error("OAuth connection timed out"));
  }, timeoutMs);
  timer.unref?.();
  complete.finally(() => clearTimeout(timer)).catch(() => undefined);
  if (options.openBrowser !== false) openBrowser(authUrl);
  return {
    authUrl,
    redirectUri,
    complete,
    close: () => server.close(),
  };
}
