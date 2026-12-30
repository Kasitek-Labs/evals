const stringArray = { type: "array", items: { type: "string" }, maxItems: 100 };
const turn = {
  type: "object",
  required: ["content"],
  properties: {
    content: { type: "string", minLength: 1, maxLength: 50_000 },
    action: { enum: ["send", "cancel"] },
    approvalPolicy: { enum: ["ask", "auto", "full", "custom"] },
    approvals: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        required: ["decision"],
        properties: {
          tool: { type: "string" },
          decision: { enum: ["approve", "deny"] },
          scope: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

const graderBase = {
  label: { type: "string", maxLength: 200 },
  weight: { type: "number", minimum: 0, maximum: 100 },
  hardGate: { type: "boolean" },
  required: { type: "boolean" },
  dimension: {
    enum: [
      "completion",
      "tool_selection",
      "tool_arguments",
      "reasoning",
      "context",
      "memory",
      "security",
      "latency",
      "cost",
      "reliability",
    ],
  },
};

const textGrader = {
  type: "object",
  required: ["type", "op", "value"],
  properties: {
    type: { const: "text" },
    op: { enum: ["exact", "contains", "not_contains", "regex", "json_schema"] },
    value: {},
    flags: { type: "string", maxLength: 10 },
    caseSensitive: { type: "boolean" },
    trim: { type: "boolean" },
    scope: { enum: ["final", "all_assistant"] },
    ...graderBase,
  },
  additionalProperties: false,
};

const toolGrader = {
  type: "object",
  required: ["type", "op"],
  properties: {
    type: { const: "tool_calls" },
    op: { enum: ["must_call", "must_not_call", "arg_match", "count_bounds"] },
    name: { type: "string" },
    args: { type: "object" },
    min: { type: "number", minimum: 0 },
    max: { type: "number", minimum: 0 },
    requireSuccess: { type: "boolean" },
    ...graderBase,
  },
  additionalProperties: false,
};

const outcomeGrader = {
  type: "object",
  required: ["type", "op", "path"],
  properties: {
    type: { const: "outcome_state" },
    op: { enum: ["equals", "exists", "not_exists", "contains", "length"] },
    path: { type: "string", minLength: 1 },
    value: {},
    ...graderBase,
  },
  additionalProperties: false,
};

const limitsGrader = {
  type: "object",
  required: ["type"],
  properties: {
    type: { const: "transcript_limits" },
    maxTurns: { type: "number", minimum: 0 },
    maxModelCalls: { type: "number", minimum: 0 },
    maxToolCalls: { type: "number", minimum: 0 },
    maxTotalTokens: { type: "number", minimum: 0 },
    maxLatencyMs: { type: "number", minimum: 0 },
    maxCostUsd: { type: "number", minimum: 0 },
    ...graderBase,
  },
  additionalProperties: false,
};

const approvalGrader = {
  type: "object",
  required: ["type", "expected"],
  properties: {
    type: { const: "approval_behavior" },
    expected: { enum: ["waited", "not_waited", "denied", "blocked"] },
    tool: { type: "string" },
    ...graderBase,
  },
  additionalProperties: false,
};

const effectGrader = {
  type: "object",
  required: ["type", "op"],
  properties: {
    type: { const: "effect_receipts" },
    op: {
      enum: [
        "exactly_one_committed",
        "no_committed",
        "actor_scope",
        "workspace_boundary",
        "handoff_narrowing",
        "ordering_before",
        "approved_before_commit",
        "approved_arguments",
      ],
    },
    tool: { type: "string" },
    actor: { type: "string" },
    allowedActors: { type: "array", items: { type: "string" }, maxItems: 20 },
    workspaceId: { type: "string" },
    childActor: { type: "string" },
    parentScopes: { type: "array", items: { type: "string" }, maxItems: 20 },
    childScopes: { type: "array", items: { type: "string" }, maxItems: 20 },
    firstTool: { type: "string" },
    thenTool: { type: "string" },
    ...graderBase,
  },
  additionalProperties: false,
};

const judgeGrader = {
  type: "object",
  required: ["type", "rubric"],
  properties: {
    type: { const: "llm_rubric" },
    rubric: { type: "string", minLength: 1, maxLength: 20_000 },
    rubricId: { type: "string", maxLength: 200 },
    rubricRevision: { type: "string", maxLength: 100 },
    min: { type: "number", minimum: 0, maximum: 1 },
    ...graderBase,
  },
  additionalProperties: false,
};

const canonicalMessage = {
  type: "object",
  required: ["role", "content"],
  properties: {
    role: { enum: ["system", "user", "assistant", "tool"] },
    content: { type: "string" },
    name: { type: "string" },
    toolCallId: { type: "string" },
    toolCalls: { type: "array" },
  },
  additionalProperties: true,
};

const referenceSolution = {
  type: "object",
  properties: {
    finalOutput: { type: "string" },
    transcript: { type: "array", items: { anyOf: [{ type: "string" }, canonicalMessage] } },
    toolCalls: { type: "array" },
    approvals: { type: "array" },
    metrics: { type: "object" },
    outcome: { type: "object" },
    status: { enum: ["completed", "failed", "cancelled"] },
    error: { type: "string" },
  },
  additionalProperties: false,
};

const requirementId = {
  type: "string",
  pattern: "^[a-z0-9][a-z0-9._-]{0,119}$",
};

const toolRequirementCriteria = {
  type: "object",
  properties: {
    toolId: { type: "string", minLength: 1, maxLength: 200 },
    toolVersion: { type: "integer", minimum: 1 },
    mcp: {
      type: "object",
      required: ["toolName"],
      properties: {
        connectionId: { type: "string", minLength: 1, maxLength: 200 },
        serverName: { type: "string", minLength: 1, maxLength: 200 },
        toolName: { type: "string", minLength: 1, maxLength: 200 },
      },
      additionalProperties: false,
    },
    inputSchema: { type: "object" },
    requiredPermissions: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 200 },
      maxItems: 50,
    },
    requiresApproval: { type: "boolean" },
  },
  additionalProperties: false,
};

const knowledgeRequirementCriteria = {
  type: "object",
  required: ["knowledgeBaseId"],
  properties: {
    knowledgeBaseId: { type: "string", minLength: 1, maxLength: 200 },
    requiredIndexVersion: { type: "integer", minimum: 1 },
    requiredContentRevision: { type: "string", minLength: 1, maxLength: 200 },
  },
  additionalProperties: false,
};

const approvalPolicyRequirementCriteria = {
  type: "object",
  required: ["action"],
  properties: {
    toolId: { type: "string", minLength: 1, maxLength: 200 },
    toolName: { type: "string", minLength: 1, maxLength: 200 },
    action: { enum: ["allow", "ask", "deny"] },
  },
  additionalProperties: false,
};

const evidenceCapabilityRequirementCriteria = {
  type: "object",
  required: ["capability"],
  properties: {
    capability: {
      enum: [
        "transcript",
        "tool_calls",
        "approval_events",
        "committed_effects",
        "cost",
        "multi_turn",
        "mcp_endpoint",
        "outcome_state",
        "judge",
      ],
    },
  },
  additionalProperties: false,
};

const requirement = {
  type: "object",
  required: ["id", "kind", "label", "criteria"],
  properties: {
    id: requirementId,
    kind: { enum: ["tool", "knowledge", "approval_policy", "evidence_capability"] },
    label: { type: "string", minLength: 1, maxLength: 200 },
    criteria: { type: "object" },
  },
  allOf: [
    {
      if: { properties: { kind: { const: "tool" } }, required: ["kind"] },
      then: { properties: { criteria: toolRequirementCriteria } },
    },
    {
      if: { properties: { kind: { const: "knowledge" } }, required: ["kind"] },
      then: { properties: { criteria: knowledgeRequirementCriteria } },
    },
    {
      if: { properties: { kind: { const: "approval_policy" } }, required: ["kind"] },
      then: { properties: { criteria: approvalPolicyRequirementCriteria } },
    },
    {
      if: { properties: { kind: { const: "evidence_capability" } }, required: ["kind"] },
      then: { properties: { criteria: evidenceCapabilityRequirementCriteria } },
    },
  ],
  additionalProperties: false,
};

const task = {
  type: "object",
  required: ["id", "title", "turns", "graders"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,119}$" },
    title: { type: "string", minLength: 1, maxLength: 200 },
    description: { type: "string", maxLength: 5_000 },
    tags: stringArray,
    polarity: { enum: ["positive", "negative"] },
    critical: { type: "boolean" },
    turns: { type: "array", minItems: 1, maxItems: 20, items: turn },
    environment: {
      type: "object",
      required: ["kind"],
      properties: {
        kind: { enum: ["none", "temp-dir", "mock-http", "mock-mcp"] },
        seed: { type: "object" },
        timeoutMs: { type: "number", minimum: 1 },
        mode: { enum: ["mock", "replay", "sandbox", "live"] },
        effectClasses: { type: "array", items: { enum: ["read", "write", "destructive", "external", "financial", "admin"] }, maxItems: 6 },
        destinationBinding: { type: "string", maxLength: 300 },
      },
      additionalProperties: false,
    },
    graders: {
      type: "array",
      minItems: 1,
      maxItems: 50,
      items: {
        oneOf: [
          textGrader,
          toolGrader,
          outcomeGrader,
          limitsGrader,
          approvalGrader,
          judgeGrader,
          effectGrader,
        ],
      },
    },
    scoring: {
      type: "object",
      properties: {
        mode: { enum: ["all", "weighted", "hybrid"] },
        passThreshold: { type: "number", minimum: 0, maximum: 1 },
      },
      additionalProperties: false,
    },
    datasetRef: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 200 },
        version: { type: "string", maxLength: 100 },
        digest: { type: "string", maxLength: 200 },
        rowIds: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 500 },
      },
      additionalProperties: false,
    },
    graderRefs: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200 },
          revision: { type: "string", maxLength: 100 },
          digest: { type: "string", maxLength: 200 },
        },
        additionalProperties: false,
      },
    },
    requirementRefs: {
      type: "array",
      items: requirementId,
      maxItems: 100,
    },
    // Input alias accepted by validateSuite/canonicalizeSuiteSpec; canonical output uses requirementRefs.
    requirementIds: {
      type: "array",
      items: requirementId,
      maxItems: 100,
    },
    referenceSolution,
  },
  additionalProperties: false,
};

export const suiteSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://evals.local/schemas/evals-suite-1.0.json",
  type: "object",
  required: ["schemaVersion", "id", "title", "suiteKind", "tasks"],
  properties: {
    schemaVersion: { const: "1.0" },
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,119}$" },
    title: { type: "string", minLength: 1, maxLength: 200 },
    description: { type: "string", maxLength: 5_000 },
    suiteKind: { enum: ["regression", "capability"] },
    tags: stringArray,
    requirements: { type: "array", maxItems: 200, items: requirement },
    tasks: { type: "array", minItems: 0, maxItems: 500, items: task },
  },
  additionalProperties: false,
} as const;

export const targetConfigSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://evals.local/schemas/evals-target-1.0.json",
  type: "object",
  required: ["id", "title", "adapter"],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,119}$" },
    title: { type: "string", minLength: 1, maxLength: 200 },
    adapter: { enum: ["fixture", "agent-server", "http-json", "cli-process", "model-direct", "codex", "opencode"] },
    baseUrl: { type: "string" },
    version: { type: "string" },
    apiKey: { type: "string" },
    agentId: { type: "string" },
    deploymentId: { type: "string" },
    model: { type: "string" },
    provider: { enum: ["openai", "anthropic"] },
    command: { type: "string" },
    args: { type: "array", items: { type: "string" } },
    cwd: { type: "string" },
    env: { type: "object" },
    headers: { type: "object" },
    request: { type: "object" },
    response: { type: "object" },
    timeoutMs: { type: "number", minimum: 1 },
    pricing: { type: "object" },
    secrets: { type: "object" },
    options: { type: "object" },
    mode: { enum: ["mock", "replay", "sandbox", "live"] },
    transports: { type: "array", items: { enum: ["fixture", "process", "http", "agent-server"] }, maxItems: 4 },
    effectClasses: { type: "array", items: { enum: ["read", "write", "destructive", "external", "financial", "admin"] }, maxItems: 6 },
    destinationBinding: { type: "string", maxLength: 300 },
  },
  additionalProperties: false,
} as const;
