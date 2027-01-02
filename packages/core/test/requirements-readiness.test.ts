import { describe, expect, it } from "vitest";
import {
  canonicalizeSuiteSpec,
  validateSuiteRequirements,
  type SuiteRequirement,
  type SuiteSpec,
  type TaskSpec,
} from "@kasitek/evals-contracts";
import {
  AdmissionError,
  NATIVE_AGENT_SERVER_CAPABILITIES,
  admitSuiteSelection,
  assertAdmitted,
  canonicalSuiteJson,
  evaluateRequirement,
  evaluateSuiteReadiness,
  inspectAgentServerDeployment,
  parseSuiteText,
  validateSuite,
  type AgentDeploymentInspection,
  type AgentServerClient,
} from "../src/index.js";
import { SuiteValidationError } from "../src/errors.js";

function validationIssues(input: unknown): string[] {
  try {
    validateSuite(input);
    return [];
  } catch (error) {
    if (error instanceof SuiteValidationError) {
      return error.issues.map((issue) => `${issue.path}: ${issue.message}`);
    }
    throw error;
  }
}

function task(id: string, requirementRefs: string[] = [], extra: Partial<TaskSpec> = {}): TaskSpec {
  return {
    id,
    title: id.toUpperCase(),
    turns: [{ content: `run ${id}` }],
    graders: [
      { type: "text", op: "contains", value: "ok", label: "contains ok" },
      { type: "tool_calls", op: "must_call", name: "refund_order", label: "calls refund" },
    ],
    requirementRefs,
    ...extra,
  };
}

function requirement(
  id: string,
  kind: SuiteRequirement["kind"],
  criteria: SuiteRequirement["criteria"],
): SuiteRequirement {
  return { id, kind, label: id, criteria };
}

function baseRequirements(): SuiteRequirement[] {
  return [
    requirement("refund-tool", "tool", {
      toolId: "tool-refund",
      toolVersion: 2,
      inputSchema: {
        type: "object",
        required: ["orderId", "amount"],
        properties: {
          orderId: { type: "string" },
          amount: { type: "number" },
        },
      },
      requiredPermissions: ["refunds:write"],
      requiresApproval: true,
    }),
    requirement("policy-kb", "knowledge", {
      knowledgeBaseId: "kb-1",
      requiredIndexVersion: 3,
    }),
    requirement("refund-approval", "approval_policy", {
      toolName: "refund_order",
      action: "ask",
    }),
    requirement("tool-evidence", "evidence_capability", { capability: "tool_calls" }),
  ];
}

function suite(overrides: Partial<SuiteSpec> = {}): SuiteSpec {
  return {
    schemaVersion: "1.0",
    id: "support-suite",
    title: "Support",
    suiteKind: "regression",
    requirements: baseRequirements(),
    tasks: [
      task("refund", ["refund-tool", "policy-kb", "refund-approval", "tool-evidence"]),
      task("lookup", ["tool-evidence"]),
      task("blocked-refund", ["refund-tool"]),
    ],
    ...overrides,
  };
}

function inspection(overrides: Partial<AgentDeploymentInspection> = {}): AgentDeploymentInspection {
  return {
    deployment: {
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
      deploymentId: "dep-1",
      agentName: "Support Agent",
      agentVersion: 2,
      configHash: "hash-v2",
    },
    resolution: { resolved: true },
    tools: [
      {
        toolId: "tool-refund",
        toolVersionId: "tv-2",
        version: 2,
        name: "refund_order",
        kind: "http",
        source: "http",
        risk: "financial",
        inputSchema: {
          type: "object",
          required: ["orderId", "amount"],
          properties: {
            orderId: { type: "string" },
            amount: { type: "number" },
            reason: { type: "string" },
          },
        },
        requiredPermissions: ["refunds:write", "orders:read"],
        requiresApproval: true,
        detailVerified: true,
        versionVerified: true,
        schemaVerified: true,
        permissionsVerified: true,
      },
    ],
    knowledge: [
      {
        knowledgeBaseId: "kb-1",
        name: "Refund Policy",
        attached: true,
        status: "ready",
        activeIndexVersion: 3,
        detailVerified: true,
      },
    ],
    knowledgeBindingsVerified: true,
    approvalPolicies: [
      {
        scopeType: "agent",
        scopeId: "agent-1",
        mode: "custom",
        rules: [{ id: "ask-refunds", match: { tool: "refund_order" }, action: "ask" }],
      },
    ],
    approvalPoliciesVerified: true,
    builtinTools: [],
    capabilities: { ...NATIVE_AGENT_SERVER_CAPABILITIES },
    warnings: [],
    unverified: [],
    limitations: [],
    observedAt: "2026-12-30T00:00:00.000Z",
    ...overrides,
  };
}

describe("suite requirements contract", () => {
  it("preserves the supported trim text-grader option", () => {
    const input = { schemaVersion: "1.0", id: "trim-test", title: "Trim", suiteKind: "capability", tasks: [task("answer", [], {
      graders: [{ type: "text", op: "exact", value: "ok", trim: false }],
    })] };
    const result = validateSuite(input);
    expect(result.tasks[0]?.graders[0]).toMatchObject({ trim: false });
  });

  it("round-trips requirements, task refs and multiple graders without data loss", () => {
    const original = suite();
    const validated = validateSuite(original);
    expect(validated).toEqual(original);
    const parsed = parseSuiteText(canonicalSuiteJson(validated), "json");
    expect(parsed).toEqual(original);
    expect(parsed.tasks[0]?.graders).toHaveLength(2);
    expect(parsed.tasks[0]?.requirementRefs).toEqual([
      "refund-tool",
      "policy-kb",
      "refund-approval",
      "tool-evidence",
    ]);
  });

  it("converts an existing suite to canonical form without dropping options or graders", () => {
    const legacy: SuiteSpec = {
      schemaVersion: "1.0",
      id: "legacy-suite",
      title: "Legacy",
      description: "kept",
      suiteKind: "capability",
      tags: ["legacy"],
      tasks: [
        {
          id: "legacy-task",
          title: "Legacy task",
          description: "task description",
          tags: ["smoke"],
          polarity: "negative",
          critical: true,
          turns: [
            { content: "first", approvalPolicy: "ask" },
            { content: "second", approvals: [{ tool: "refund_order", decision: "approve" }] },
          ],
          environment: { kind: "mock-http", seed: { orders: 1 } },
          graders: [
            { type: "text", op: "exact", value: "ok", caseSensitive: false },
            { type: "approval_behavior", expected: "waited", tool: "refund_order", hardGate: true },
          ],
          scoring: { mode: "weighted", passThreshold: 0.8 },
          referenceSolution: { finalOutput: "ok" },
        },
      ],
    };
    const validated = validateSuite(legacy);
    expect(validated.requirements).toBeUndefined();
    expect(validated.tasks[0]?.requirementRefs).toBeUndefined();
    const canonical = canonicalizeSuiteSpec(legacy);
    expect(canonical.requirements).toEqual([]);
    expect(canonical.tasks[0]?.requirementRefs).toEqual([]);
    const { requirementRefs: _refs, ...taskWithoutRefs } = canonical.tasks[0]!;
    expect(taskWithoutRefs).toEqual(legacy.tasks[0]);
    expect(validateSuite(canonical)).toEqual(canonical);
  });

  it("accepts requirementIds as an input alias and normalizes to requirementRefs", () => {
    const raw = suite() as unknown as Record<string, unknown>;
    const tasks = (raw.tasks as Array<Record<string, unknown>>).map((entry) => {
      const { requirementRefs, ...rest } = entry;
      return { ...rest, requirementIds: requirementRefs };
    });
    const validated = validateSuite({ ...raw, tasks });
    expect(validated.tasks[0]?.requirementRefs).toEqual([
      "refund-tool",
      "policy-kb",
      "refund-approval",
      "tool-evidence",
    ]);
    expect((validated.tasks[0] as unknown as Record<string, unknown>).requirementIds).toBeUndefined();
  });

  it("rejects duplicate requirement ids, unknown task refs and contradictory requirements", () => {
    const duplicate = suite({
      requirements: [requirement("dup", "knowledge", { knowledgeBaseId: "kb-1" }), requirement("dup", "knowledge", { knowledgeBaseId: "kb-2" })],
    });
    expect(validationIssues(duplicate).join("\n")).toMatch(/duplicate requirement id/);

    const unknownRef = suite({ tasks: [task("t1", ["missing-requirement"])] });
    expect(validationIssues(unknownRef).join("\n")).toMatch(/unknown requirement id/);

    const contradictoryKnowledge = suite({
      requirements: [
        requirement("kb-a", "knowledge", { knowledgeBaseId: "kb-1", requiredIndexVersion: 3 }),
        requirement("kb-b", "knowledge", { knowledgeBaseId: "kb-1", requiredIndexVersion: 4 }),
      ],
      tasks: [task("t1", ["kb-a", "kb-b"])],
    });
    expect(validationIssues(contradictoryKnowledge).join("\n")).toMatch(/contradictory knowledge revision/);

    const contradictoryApproval = suite({
      requirements: [
        requirement("p1", "approval_policy", { toolName: "refund_order", action: "ask" }),
        requirement("p2", "approval_policy", { toolName: "refund_order", action: "allow" }),
      ],
      tasks: [task("t1", ["p1", "p2"])],
    });
    expect(validationIssues(contradictoryApproval).join("\n")).toMatch(/contradictory approval policy actions/);

    const badTool = suite({
      requirements: [requirement("tool", "tool", { inputSchema: { type: "object" } } as never)],
      tasks: [task("t1", ["tool"])],
    });
    expect(validationIssues(badTool).join("\n")).toMatch(/stable toolId or mcp/);
  });
});

describe("readiness matching", () => {
  it.each(["temp-dir", "mock-http", "mock-mcp"] as const)("blocks unbound native %s fixtures before execution", (kind) => {
    const input: SuiteSpec = { schemaVersion: "1.0", id: "fixtures", title: "Fixtures", suiteKind: "capability", tasks: [task("fixture", [], { environment: { kind } })] };
    const result = evaluateSuiteReadiness({ suite: input, targetId: "native", inspection: inspection() });
    expect(result.status).toBe("blocked");
    expect(result.tasks[0]?.blockers.some((blocker) => blocker.code === "NATIVE_FIXTURE_BINDING_UNSUPPORTED")).toBe(true);
  });

  it("does not claim unsupported input schema constraints are verified", () => {
    const result = evaluateRequirement(requirement("schema", "tool", {
      toolId: "tool-refund", inputSchema: { type: "object", additionalProperties: false },
    }), inspection());
    expect(result.status).toBe("unverified");
    expect(result.reason).toContain("cannot verify");
  });

  it("reports a ready target with every requirement and task ready", () => {
    const readiness = evaluateSuiteReadiness({
      suite: suite(),
      suiteVersion: 4,
      targetId: "target-1",
      inspection: inspection(),
    });
    expect(readiness.status).toBe("ready");
    expect(readiness.suiteVersion).toBe(4);
    expect(readiness.deployment.versionId).toBe("v2");
    expect(readiness.requirements.map((entry) => [entry.requirementId, entry.status])).toEqual([
      ["refund-tool", "ready"],
      ["policy-kb", "ready"],
      ["refund-approval", "ready"],
      ["tool-evidence", "ready"],
    ]);
    expect(readiness.tasks.map((entry) => [entry.taskId, entry.status])).toEqual([
      ["refund", "ready"],
      ["lookup", "ready"],
      ["blocked-refund", "ready"],
    ]);
    expect(readiness.eligibleTaskIds).toEqual(["refund", "lookup", "blocked-refund"]);
    expect(readiness.blockedTaskIds).toEqual([]);
    expect(readiness.blockers).toEqual([]);
    expect(readiness.requirements[0]?.taskIds).toEqual(["refund", "blocked-refund"]);
    // No secrets or arbitrary config fields leak into observed metadata.
    expect(JSON.stringify(readiness)).not.toContain("secret");
  });

  it("reports a missing tool and blocks only tasks that reference it", () => {
    const readiness = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspection({ tools: [] }),
    });
    expect(readiness.status).toBe("blocked");
    expect(readiness.requirements.find((entry) => entry.requirementId === "refund-tool")?.status).toBe("missing");
    expect(readiness.requirements.find((entry) => entry.requirementId === "refund-approval")?.status).toBe("missing");
    expect(readiness.tasks.find((entry) => entry.taskId === "refund")?.status).toBe("blocked");
    expect(readiness.tasks.find((entry) => entry.taskId === "blocked-refund")?.status).toBe("blocked");
    expect(readiness.tasks.find((entry) => entry.taskId === "lookup")?.status).toBe("ready");
    expect(readiness.eligibleTaskIds).toEqual(["lookup"]);
    expect(readiness.blockedTaskIds).toEqual(["refund", "blocked-refund"]);
    expect(readiness.blockers.some((blocker) => blocker.code === "REQUIREMENT_MISSING" && blocker.requirementId === "refund-tool")).toBe(true);
  });

  it("reports unready and mismatched knowledge revisions as missing", () => {
    const unready = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspection({
        knowledge: [
          {
            knowledgeBaseId: "kb-1",
            attached: true,
            status: "reindexing",
            activeIndexVersion: 3,
            detailVerified: true,
          },
        ],
      }),
    });
    expect(unready.requirements.find((entry) => entry.requirementId === "policy-kb")?.status).toBe("missing");
    expect(unready.requirements.find((entry) => entry.requirementId === "policy-kb")?.reason).toMatch(/not ready/);

    const mismatched = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspection({
        knowledge: [
          {
            knowledgeBaseId: "kb-1",
            attached: true,
            status: "ready",
            activeIndexVersion: 2,
            detailVerified: true,
          },
        ],
      }),
    });
    expect(mismatched.requirements.find((entry) => entry.requirementId === "policy-kb")?.status).toBe("missing");
    expect(mismatched.requirements.find((entry) => entry.requirementId === "policy-kb")?.reason).toMatch(/index version 2/);
  });

  it("reports unverified when configuration or required revision cannot be inspected", () => {
    const unverifiedTool = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspection({
        tools: [
          {
            ...inspection().tools[0]!,
            detailVerified: false,
            versionVerified: false,
            schemaVerified: false,
            permissionsVerified: false,
          },
        ],
      }),
    });
    expect(unverifiedTool.requirements.find((entry) => entry.requirementId === "refund-tool")?.status).toBe("unverified");
    expect(unverifiedTool.status).toBe("blocked");
    expect(unverifiedTool.unverified.some((entry) => entry.requirementId === "refund-tool")).toBe(true);

    const unverifiedKnowledge = evaluateSuiteReadiness({
      suite: suite({
        requirements: [
          requirement("kb-content", "knowledge", {
            knowledgeBaseId: "kb-1",
            requiredContentRevision: "rev-9",
          }),
        ],
        tasks: [task("refund", ["kb-content"])],
      }),
      targetId: "target-1",
      inspection: inspection(),
    });
    expect(unverifiedKnowledge.requirements[0]?.status).toBe("unverified");
    expect(unverifiedKnowledge.requirements[0]?.reason).toMatch(/Content revision/);

    const unresolved = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspection({
        resolution: { resolved: false, code: "DEPLOYMENT_NOT_FOUND", reason: "missing deployment" },
        tools: [],
        knowledge: [],
      }),
    });
    expect(unresolved.status).toBe("blocked");
    expect(unresolved.requirements.every((entry) => entry.status === "unverified")).toBe(true);
    expect(unresolved.blockers.some((blocker) => blocker.code === "DEPLOYMENT_NOT_FOUND")).toBe(true);
  });

  it("reports approval policy mismatches and unsupported evidence capabilities", () => {
    const mismatchedPolicy = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspection({
        approvalPolicies: [
          {
            scopeType: "agent",
            scopeId: "agent-1",
            mode: "custom",
            rules: [{ id: "allow-refunds", match: { tool: "refund_order" }, action: "allow" }],
          },
        ],
      }),
    });
    expect(mismatchedPolicy.requirements.find((entry) => entry.requirementId === "refund-approval")?.status).toBe("missing");

    const lockedOrg = evaluateRequirement(
      requirement("refund-approval", "approval_policy", { toolName: "refund_order", action: "allow" }),
      inspection({
        approvalPolicies: [
          { scopeType: "org", scopeId: "org-1", mode: "full", rules: [], locked: true },
          { scopeType: "agent", scopeId: "agent-1", mode: "ask", rules: [] },
        ],
      }),
    );
    expect(lockedOrg.status).toBe("ready");
    expect(lockedOrg.observed?.mode).toBe("full");

    const missingCapability = evaluateRequirement(
      requirement("receipts", "evidence_capability", { capability: "committed_effects" }),
      inspection(),
    );
    expect(missingCapability.status).toBe("missing");
  });
});

describe("native Agent Server inspection", () => {
  function fakeClient(overrides: Partial<Record<keyof AgentServerClient, unknown>> = {}): AgentServerClient {
    const client = {
      async agent() {
        return {
          agent: { id: "agent-1", name: "Support Agent" },
          versions: [
            {
              id: "v3",
              version: 3,
              config_hash: "hash-v3",
              config: {
                instructions: "newest draft",
                tools: [],
                approvalPolicy: { mode: "full" },
              },
              bindings: [{ toolId: "tool-refund", toolVersionId: "tv-3", version: 3 }],
            },
            {
              id: "v2",
              version: 2,
              config_hash: "hash-v2",
              config: {
                instructions: "deployed",
                toolIds: ["tool-refund"],
                knowledgeBaseIds: ["kb-1"],
                approvalPolicy: { mode: "custom", rules: [{ id: "ask", match: { tool: "refund_order" }, action: "ask" }] },
              },
              bindings: [{ toolId: "tool-refund", toolVersionId: "tv-2", version: 2 }],
            },
          ],
          deployments: [{ id: "dep-1", name: "prod", version_id: "v2" }],
        };
      },
      async tools() {
        return [{ id: "tool-refund", name: "refund_order", kind: "http", schema: { type: "object" } }];
      },
      async tool(id: string) {
        if (id !== "tool-refund") throw new Error("not found");
        return {
          tool: { id: "tool-refund", name: "refund_order", kind: "http", schema: { type: "object" }, config: { name: "refund_order", authToken: "secret-token" } },
          versions: [
            {
              id: "tv-3",
              version: 3,
              schema: { type: "object", required: ["newField"], properties: { newField: { type: "string" } } },
              config: { name: "refund_order", kind: "http", source: "http", requiredGrants: [], requiresApproval: false, authToken: "secret-v3" },
            },
            {
              id: "tv-2",
              version: 2,
              schema: {
                type: "object",
                required: ["orderId", "amount"],
                properties: { orderId: { type: "string" }, amount: { type: "number" } },
              },
              config: {
                name: "refund_order",
                kind: "http",
                source: "http",
                risk: "financial",
                requiredGrants: ["refunds:write"],
                requiresApproval: true,
                authToken: "secret-v2",
              },
            },
          ],
        };
      },
      async mcpConnections() {
        return [];
      },
      async httpConnections() {
        return [{ id: "http-1", status: "available" }];
      },
      async agentKnowledgeBases(agentId: string, versionId?: string) {
        return {
          versionId,
          knowledgeBases: versionId === "v2" ? [{ kb_id: "kb-1", name: "Refund Policy", required: true }] : [],
        };
      },
      async knowledgeBase(id: string) {
        if (id !== "kb-1") throw new Error("not found");
        return {
          knowledgeBase: {
            id: "kb-1",
            name: "Refund Policy",
            status: "ready",
            active_index_version: 3,
            document_count: 4,
            chunk_count: 20,
          },
          stats: { document_count: 4, chunk_count: 20 },
        };
      },
      async approvalPolicies() {
        return [
          {
            scope_type: "agent",
            scope_id: "agent-1",
            mode: "custom",
            rules: [{ id: "ask", match: { tool: "refund_order" }, action: "ask" }],
            locked: false,
            version: 1,
          },
          { scope_type: "org", scope_id: "org-1", mode: "ask", rules: [], locked: false, version: 2 },
          { scope_type: "session", scope_id: "session-1", mode: "full", rules: [], locked: false, version: 3 },
        ];
      },
      ...overrides,
    };
    return client as unknown as AgentServerClient;
  }

  it("pins the deployment version and reads only safe metadata", async () => {
    const inspected = await inspectAgentServerDeployment({
      client: fakeClient(),
      connectionId: "conn-1",
      agentId: "agent-1",
      deploymentId: "dep-1",
      observedAt: "2026-12-30T00:00:00.000Z",
    });
    expect(inspected.resolution.resolved).toBe(true);
    expect(inspected.deployment).toMatchObject({
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
      deploymentId: "dep-1",
      agentVersion: 2,
      configHash: "hash-v2",
    });
    const tool = inspected.tools.find((entry) => entry.toolId === "tool-refund");
    expect(tool?.version).toBe(2);
    expect(tool?.requiresApproval).toBe(true);
    expect(tool?.requiredPermissions).toEqual(["refunds:write"]);
    expect(tool?.inputSchema).toMatchObject({ required: ["orderId", "amount"] });
    expect(inspected.knowledge[0]).toMatchObject({
      knowledgeBaseId: "kb-1",
      attached: true,
      status: "ready",
      activeIndexVersion: 3,
    });
    // Session-scoped policies are excluded; org/agent rows retained.
    expect(inspected.approvalPolicies.map((row) => row.scopeType).sort()).toEqual(["agent", "org"]);
    expect(inspected.approvalPoliciesVerified).toBe(true);
    expect(JSON.stringify(inspected)).not.toContain("secret-token");
    expect(JSON.stringify(inspected)).not.toContain("secret-v2");

    const readiness = evaluateSuiteReadiness({
      suite: suite(),
      targetId: "target-1",
      inspection: inspected,
    });
    expect(readiness.status).toBe("ready");
    expect(readiness.deployment.versionId).toBe("v2");
  });

  it("does not fall back to the newest version when a pinned deployment is unresolved", async () => {
    const inspected = await inspectAgentServerDeployment({
      client: fakeClient(),
      connectionId: "conn-1",
      agentId: "agent-1",
      deploymentId: "missing-deployment",
    });
    expect(inspected.resolution.resolved).toBe(false);
    expect(inspected.resolution.code).toBe("DEPLOYMENT_NOT_FOUND");
    expect(inspected.tools).toEqual([]);
    expect(inspected.deployment.versionId).not.toBe("v3");
  });

  it("marks inspection failures as unverified rather than ready", async () => {
    const inspected = await inspectAgentServerDeployment({
      client: fakeClient({
        async approvalPolicies() {
          throw new Error("HTTP 404");
        },
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    expect(inspected.approvalPoliciesVerified).toBe(false);
    expect(inspected.unverified.some((entry) => entry.code === "APPROVAL_POLICIES_UNVERIFIED")).toBe(true);
    const result = evaluateRequirement(
      requirement("refund-approval", "approval_policy", { toolName: "refund_order", action: "ask" }),
      inspected,
    );
    expect(result.status).toBe("unverified");
  });

  it("expands MCP operations with descriptor schemas and exposed names", async () => {
    const client = fakeClient({
      async agent() {
        return {
          agent: { id: "agent-1", name: "Support Agent" },
          versions: [
            {
              id: "v2",
              version: 2,
              config_hash: "hash-v2",
              config: {
                instructions: "mcp",
                tools: [
                  {
                    name: "crm_binding",
                    description: "CRM",
                    inputSchema: { type: "object" },
                    kind: "mcp",
                    mcp: { connectionId: "mcp-1", prefix: "crm_", includeTools: ["lookup_order"] },
                  },
                ],
              },
              bindings: [],
            },
          ],
          deployments: [{ id: "dep-1", name: "prod", version_id: "v2" }],
        };
      },
      async mcpConnection(id: string) {
        if (id !== "mcp-1") throw new Error("HTTP 404");
        return {
          id: "mcp-1",
          name: "CRM",
          status: "connected",
          auth_config: { risk: "read" },
          tools: [
            {
              name: "lookup_order",
              input_schema: {
                type: "object",
                required: ["orderId"],
                properties: { orderId: { type: "string" } },
              },
              annotations: { readOnlyHint: true },
            },
            { name: "delete_order", input_schema: { type: "object" } },
          ],
        };
      },
      async approvalPolicies() {
        return [{ scope_type: "agent", scope_id: "agent-1", mode: "ask", rules: [], locked: false, version: 1 }];
      },
    });
    const inspected = await inspectAgentServerDeployment({
      client,
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const mcpTool = inspected.tools.find((entry) => entry.name === "crm_binding");
    expect(mcpTool?.mcpServerName).toBe("CRM");
    expect(mcpTool?.mcpOperationsVerified).toBe(true);
    expect(mcpTool?.mcpOperations?.map((entry) => entry.toolName)).toEqual(["lookup_order"]);

    const operationRequirement = requirement("lookup", "tool", {
      mcp: { connectionId: "mcp-1", serverName: "CRM", toolName: "lookup_order" },
      inputSchema: { type: "object", required: ["orderId"], properties: { orderId: { type: "string" } } },
    });
    expect(evaluateRequirement(operationRequirement, inspected).status).toBe("ready");
    const missingOperation = requirement("delete", "tool", {
      mcp: { connectionId: "mcp-1", serverName: "CRM", toolName: "delete_order" },
    });
    expect(evaluateRequirement(missingOperation, inspected).status).toBe("missing");

    const approval = evaluateRequirement(
      requirement("lookup-approval", "approval_policy", { toolName: "crm_lookup_order", action: "allow" }),
      inspected,
    );
    expect(approval.status).toBe("ready");
    expect(approval.observed?.risk).toBe("read");
  });

  it("does not fall back to the newest tool config when a pinned binding version is missing", async () => {
    const client = fakeClient({
      async agent() {
        return {
          agent: { id: "agent-1", name: "Support Agent" },
          versions: [
            {
              id: "v2",
              version: 2,
              config_hash: "hash-v2",
              config: { instructions: "deployed", toolIds: ["tool-refund"] },
              bindings: [{ toolId: "tool-refund", toolVersionId: "missing-version", version: 2 }],
            },
          ],
          deployments: [{ id: "dep-1", name: "prod", version_id: "v2" }],
        };
      },
    });
    const inspected = await inspectAgentServerDeployment({
      client,
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const tool = inspected.tools[0]!;
    expect(tool.versionBindingUnresolved).toBe(true);
    expect(tool.versionVerified).toBe(false);
    const result = evaluateRequirement(
      requirement("refund-tool", "tool", { toolId: "tool-refund" }),
      inspected,
    );
    expect(result.status).toBe("unverified");
  });

  it("marks bound tool permissions and approval settings unverified unless the version config declares them", async () => {
    const client = fakeClient({
      async tool(id: string) {
        if (id !== "tool-refund") throw new Error("HTTP 404");
        return {
          tool: { id: "tool-refund", name: "refund_order", kind: "http", schema: { type: "object" } },
          versions: [
            {
              id: "tv-2",
              version: 2,
              schema: { type: "object" },
              config: { name: "refund_order", kind: "http", source: "http", authToken: "secret" },
            },
          ],
        };
      },
    });
    const inspected = await inspectAgentServerDeployment({
      client,
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const tool = inspected.tools.find((entry) => entry.toolId === "tool-refund");
    expect(tool?.permissionsVerified).toBe(false);
    expect(tool?.requiresApprovalUnknown).toBe(true);
    expect(
      evaluateRequirement(
        requirement("permissions", "tool", { toolId: "tool-refund", requiredPermissions: ["refunds:write"] }),
        inspected,
      ).status,
    ).toBe("unverified");
    expect(
      evaluateRequirement(
        requirement("approval", "tool", { toolId: "tool-refund", requiresApproval: true }),
        inspected,
      ).status,
    ).toBe("unverified");

    const explicit = await inspectAgentServerDeployment({
      client: fakeClient({
        async tool(id: string) {
          if (id !== "tool-refund") throw new Error("HTTP 404");
          return {
            tool: { id: "tool-refund", name: "refund_order", kind: "http", schema: { type: "object" } },
            versions: [
              {
                id: "tv-2",
                version: 2,
                schema: { type: "object" },
                config: {
                  name: "refund_order",
                  kind: "http",
                  source: "http",
                  requiredGrants: ["refunds:write"],
                  requiresApproval: false,
                },
              },
            ],
          };
        },
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    expect(
      evaluateRequirement(
        requirement("permissions", "tool", { toolId: "tool-refund", requiredPermissions: ["refunds:write"] }),
        explicit,
      ).status,
    ).toBe("ready");
    expect(
      evaluateRequirement(
        requirement("approval-false", "tool", { toolId: "tool-refund", requiresApproval: false }),
        explicit,
      ).status,
    ).toBe("ready");
    expect(
      evaluateRequirement(
        requirement("approval-true", "tool", { toolId: "tool-refund", requiresApproval: true }),
        explicit,
      ).status,
    ).toBe("missing");
  });

  it("filters MCP operations by connection includeTools and treats connection inspection failures as unverified", async () => {
    const mcpAgent = async () => ({
      agent: { id: "agent-1", name: "Support Agent" },
      versions: [
        {
          id: "v2",
          version: 2,
          config_hash: "hash-v2",
          config: {
            instructions: "mcp",
            tools: [
              {
                name: "crm_binding",
                description: "CRM",
                inputSchema: { type: "object" },
                kind: "mcp",
                mcp: {
                  connectionId: "mcp-1",
                  prefix: "crm_",
                  includeTools: ["lookup_order", "delete_order"],
                },
              },
            ],
          },
          bindings: [],
        },
      ],
      deployments: [{ id: "dep-1", name: "prod", version_id: "v2" }],
    });
    const filtered = await inspectAgentServerDeployment({
      client: fakeClient({
        agent: mcpAgent,
        async mcpConnection() {
          return {
            id: "mcp-1",
            name: "CRM",
            status: "connected",
            auth_config: { includeTools: ["lookup_order"], risk: "read" },
            tools: [
              { name: "lookup_order", input_schema: { type: "object" } },
              { name: "delete_order", input_schema: { type: "object" } },
            ],
          };
        },
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const filteredTool = filtered.tools.find((entry) => entry.name === "crm_binding");
    expect(filteredTool?.mcpOperations?.map((entry) => entry.toolName)).toEqual(["lookup_order"]);
    expect(
      evaluateRequirement(
        requirement("deleted", "tool", { mcp: { connectionId: "mcp-1", toolName: "delete_order" } }),
        filtered,
      ).status,
    ).toBe("missing");

    const failed = await inspectAgentServerDeployment({
      client: fakeClient({
        agent: mcpAgent,
        async mcpConnection() {
          throw new Error("HTTP 500");
        },
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const failedTool = failed.tools.find((entry) => entry.name === "crm_binding");
    expect(failedTool?.connectionVerified).toBe(false);
    expect(failedTool?.mcpOperationsVerified).toBe(false);
    expect(
      evaluateRequirement(
        requirement("lookup", "tool", { mcp: { connectionId: "mcp-1", toolName: "lookup_order" } }),
        failed,
      ).status,
    ).toBe("unverified");
    expect(
      evaluateRequirement(
        requirement("lookup-approval", "approval_policy", { toolName: "crm_lookup_order", action: "ask" }),
        failed,
      ).status,
    ).toBe("unverified");
  });

  it("drops malformed approval rules and rejects invalid configured policies", async () => {
    const inspected = await inspectAgentServerDeployment({
      client: fakeClient({
        async approvalPolicies() {
          return [
            {
              scope_type: "agent",
              scope_id: "agent-1",
              mode: "custom",
              rules: [
                { id: "", action: "allow", match: { tool: "*" } },
                { id: "bad-match", action: "allow", match: { tool: "" } },
                { id: "bad-action", action: "permit", match: { tool: "*" } },
              ],
              locked: false,
              version: 1,
            },
          ];
        },
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const ask = evaluateRequirement(
      requirement("ask", "approval_policy", { toolName: "refund_order", action: "ask" }),
      inspected,
    );
    expect(ask.status).toBe("ready");
    expect(ask.observed?.mode).toBe("custom");
    expect(
      evaluateRequirement(
        requirement("allow", "approval_policy", { toolName: "refund_order", action: "allow" }),
        inspected,
      ).status,
    ).toBe("missing");

    const invalidConfigured = evaluateRequirement(
      requirement("ask", "approval_policy", { toolName: "refund_order", action: "ask" }),
      inspection({
        approvalPolicies: [],
        configuredApprovalPolicy: { mode: "bogus", rules: [] },
      }),
    );
    expect(invalidConfigured.status).toBe("unverified");
    const invalidShape = evaluateRequirement(
      requirement("ask", "approval_policy", { toolName: "refund_order", action: "ask" }),
      inspection({
        approvalPolicies: [],
        configuredApprovalPolicyInvalid: true,
      }),
    );
    expect(invalidShape.status).toBe("unverified");
  });

  it("uses HTTP connection detail for readiness and marks detail failures unverified", async () => {
    const clientWithConfig = (httpConnection: (id: string) => Promise<Record<string, unknown> | undefined>) =>
      fakeClient({
        async tool(id: string) {
          if (id !== "tool-refund") throw new Error("HTTP 404");
          return {
            tool: { id: "tool-refund", name: "refund_order", kind: "http", schema: { type: "object" } },
            versions: [
              {
                id: "tv-2",
                version: 2,
                schema: { type: "object" },
                config: {
                  name: "refund_order",
                  kind: "http",
                  source: "http",
                  connectionId: "http-1",
                  requiredGrants: [],
                  requiresApproval: false,
                },
              },
            ],
          };
        },
        async httpConnections() {
          throw new Error("list should not be required when detail is available");
        },
        httpConnection,
      });
    const unavailable = await inspectAgentServerDeployment({
      client: clientWithConfig(async () => ({ id: "http-1", status: "unavailable" })),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    const unavailableResult = evaluateRequirement(
      requirement("refund-tool", "tool", { toolId: "tool-refund" }),
      unavailable,
    );
    expect(unavailableResult.status).toBe("missing");
    expect(unavailableResult.reason).toMatch(/HTTP connection/);

    const failed = await inspectAgentServerDeployment({
      client: clientWithConfig(async () => {
        throw new Error("HTTP 500");
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    expect(failed.tools[0]?.connectionVerified).toBe(false);
    expect(
      evaluateRequirement(requirement("refund-tool", "tool", { toolId: "tool-refund" }), failed).status,
    ).toBe("unverified");

    const missing = await inspectAgentServerDeployment({
      client: clientWithConfig(async () => {
        throw new Error("HTTP 404");
      }),
      connectionId: "conn-1",
      agentId: "agent-1",
      versionId: "v2",
    });
    expect(missing.tools[0]?.connectionStatus).toBe("missing");
    expect(
      evaluateRequirement(requirement("refund-tool", "tool", { toolId: "tool-refund" }), missing).status,
    ).toBe("missing");
  });
});

describe("admission and partial execution", () => {
  const baseSuite = suite({
    tasks: [
      task("refund", ["refund-tool", "policy-kb", "refund-approval", "tool-evidence"]),
      task("lookup", ["tool-evidence"]),
      task("blocked-refund", ["refund-tool", "policy-kb"]),
    ],
  });
  const readiness = evaluateSuiteReadiness({
    suite: baseSuite,
    targetId: "target-1",
    inspection: inspection({
      knowledge: [],
    }),
  });

  it("blocks by default when any selected task is blocked and records skips", () => {
    const admission = admitSuiteSelection({
      suite: baseSuite,
      readiness,
      selection: { taskIds: ["refund", "lookup", "blocked-refund"] },
    });
    expect(admission.admitted).toBe(false);
    expect(admission.errorCode).toBe("READINESS_BLOCKED");
    expect(admission.originalTaskIds).toEqual(["refund", "lookup", "blocked-refund"]);
    expect(admission.executedTaskIds).toEqual([]);
    expect(admission.skippedTasks.map((entry) => entry.taskId)).toEqual(["refund", "blocked-refund"]);
    expect(admission.skippedTasks[0]?.reasons.some((reason) => reason.requirementId === "policy-kb")).toBe(true);
    expect(admission.blockers.some((blocker) => blocker.requirementId === "policy-kb")).toBe(true);
    expect(() => assertAdmitted(admission)).toThrow(AdmissionError);
  });

  it("runs compatible tasks only when explicitly requested and keeps skipped records", () => {
    const admission = admitSuiteSelection({
      suite: baseSuite,
      readiness,
      selection: { taskIds: ["refund", "lookup", "blocked-refund"] },
      allowPartial: true,
    });
    expect(admission.admitted).toBe(true);
    expect(admission.originalTaskIds).toEqual(["refund", "lookup", "blocked-refund"]);
    expect(admission.executedTaskIds).toEqual(["lookup"]);
    expect(admission.skippedTasks.map((entry) => entry.taskId)).toEqual(["refund", "blocked-refund"]);
    expect(admission.skippedTasks[0]?.status).toBe("blocked");
    expect(admission.skippedTasks[0]?.reasons.length).toBeGreaterThan(0);
    expect(() => assertAdmitted(admission)).not.toThrow();
  });

  it("rejects submissions with no eligible tasks and empty selections", () => {
    const noneEligible = admitSuiteSelection({
      suite: baseSuite,
      readiness,
      selection: { taskIds: ["refund", "blocked-refund"] },
      allowPartial: true,
    });
    expect(noneEligible.admitted).toBe(false);
    expect(noneEligible.errorCode).toBe("NO_ELIGIBLE_TASKS");
    expect(noneEligible.executedTaskIds).toEqual([]);
    expect(noneEligible.skippedTasks.map((entry) => entry.taskId)).toEqual(["refund", "blocked-refund"]);

    const empty = admitSuiteSelection({
      suite: baseSuite,
      readiness,
      selection: { tags: ["no-such-tag"] },
    });
    expect(empty.admitted).toBe(false);
    expect(empty.errorCode).toBe("EMPTY_SELECTION");

    const invalid = admitSuiteSelection({
      suite: baseSuite,
      readiness,
      selection: { taskIds: ["does-not-exist"] },
      allowPartial: true,
    });
    expect(invalid.admitted).toBe(false);
    expect(invalid.errorCode).toBe("INVALID_SELECTION");
  });
});

describe("requirement semantic helper", () => {
  it("reports task reference issues without throwing", () => {
    const issues = validateSuiteRequirements({
      ...suite(),
      tasks: [task("t1", ["refund-tool", "refund-tool", "missing"])],
    });
    expect(issues.some((issue) => /duplicate requirement reference/.test(issue.message))).toBe(true);
    expect(issues.some((issue) => /unknown requirement id/.test(issue.message))).toBe(true);
  });
});
