export interface ProductChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
  taskId: string | null;
  sources: Array<Record<string, unknown>>;
}

export interface AgentTrace {
  task: Record<string, unknown> | null;
  operations: Array<Record<string, unknown>>;
  events: Array<Record<string, unknown>>;
  artifacts?: Array<Record<string, unknown>>;
  children?: Array<Record<string, unknown>>;
  webSources?: Array<Record<string, unknown>>;
  evidence?: Array<Record<string, unknown>>;
  actions?: Array<Record<string, unknown>>;
  resources?: Array<Record<string, unknown>>;
}

export interface AgentTurnResult {
  state: string;
  conversationId: string;
  taskId: string;
  output: string;
  messages: ProductChatMessage[];
  trace: AgentTrace | null;
  latencyMs: number;
  tokens: number | null;
}

export class ProductChatError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProductChatError";
  }
}
