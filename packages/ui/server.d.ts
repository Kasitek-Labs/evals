import type { Server } from "node:http";

export interface UiServerOptions {
  root?: string;
  publicDir?: string;
  cliPath?: string;
  autoImport?: boolean;
  runs?: Map<string, unknown>;
}

export interface StartUiServerOptions extends UiServerOptions {
  port?: number;
  host?: string;
}

export function createUiServer(options?: UiServerOptions): Server;
export function startUiServer(options?: StartUiServerOptions): Promise<Server>;
