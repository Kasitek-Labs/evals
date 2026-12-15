import { describe, expect, it } from "vitest";
import { parseSuiteText, validateSuite } from "../src/loader.js";
import { SuiteValidationError } from "../src/errors.js";

const valid = {
  schemaVersion: "1.0",
  id: "smoke",
  title: "Smoke suite",
  suiteKind: "regression",
  tasks: [
    {
      id: "hello",
      title: "Says hello",
      turns: [{ content: "Say hello" }],
      graders: [{ type: "text", op: "contains", value: "hello" }],
      referenceSolution: { finalOutput: "hello" },
    },
  ],
};

describe("suite loading and validation", () => {
  it("loads YAML and JSON through the same schema", () => {
    const yaml = `schemaVersion: "1.0"
id: smoke
title: Smoke suite
suiteKind: regression
tasks:
  - id: hello
    title: Says hello
    turns:
      - content: Say hello
    graders:
      - type: text
        op: contains
        value: hello
    referenceSolution:
      finalOutput: hello
`;
    expect(parseSuiteText(yaml, "yaml").tasks[0]?.id).toBe("hello");
    expect(parseSuiteText(JSON.stringify(valid), "json").tasks[0]?.id).toBe("hello");
  });

  it("rejects duplicate task ids", () => {
    expect(() =>
      validateSuite({
        ...valid,
        tasks: [valid.tasks[0], { ...valid.tasks[0], title: "Again" }],
      }),
    ).toThrow(SuiteValidationError);
  });

  it("rejects invalid regex graders", () => {
    expect(() =>
      validateSuite({
        ...valid,
        tasks: [
          {
            ...valid.tasks[0],
            graders: [{ type: "text", op: "regex", value: "[" }],
          },
        ],
      }),
    ).toThrow(SuiteValidationError);
  });

  it("reports file, line and column for YAML validation errors", () => {
    try {
      parseSuiteText(
        `schemaVersion: "1.0"
id: smoke
title: Smoke suite
suiteKind: regression
tasks:
  - id: hello
    title: Says hello
    turns:
      - content: Say hello
    graders:
      - type: text
        op: regex
        value: "["
`,
        "yaml",
        "broken.yaml",
      );
      throw new Error("expected validation failure");
    } catch (error) {
      expect(error).toBeInstanceOf(SuiteValidationError);
      const issue = (error as SuiteValidationError).issues[0];
      expect(issue?.file).toBe("broken.yaml");
      expect(issue?.line).toBeGreaterThan(0);
      expect(issue?.path).toContain("/tasks/0/graders/0");
    }
  });

  it("rejects duplicate YAML keys and unknown tags", () => {
    expect(() =>
      parseSuiteText(
        `schemaVersion: "1.0"
id: smoke
id: other
title: Smoke
suiteKind: regression
tasks: []
`,
        "yaml",
      ),
    ).toThrow(/valid YAML/i);
    expect(() =>
      parseSuiteText(
        `schemaVersion: "1.0"
id: smoke
title: !unknown Smoke
suiteKind: regression
tasks: []
`,
        "yaml",
      ),
    ).toThrow(/custom tag/i);
  });
});

describe("EVL-14 effect receipt grader schema", () => {
  it("accepts a declarative effect_receipts grader and rejects unknown ops", () => {
    const suite = {
      ...valid,
      tasks: [
        {
          ...valid.tasks[0],
          graders: [
            { type: "effect_receipts", op: "handoff_narrowing", tool: "create_job", childActor: "child-1", parentScopes: ["job:read", "job:write"], childScopes: ["job:read"], hardGate: true },
          ],
        },
      ],
    };
    expect(validateSuite(suite).tasks[0]?.graders[0]?.type).toBe("effect_receipts");
    expect(() =>
      validateSuite({
        ...suite,
        tasks: [{ ...suite.tasks[0], graders: [{ type: "effect_receipts", op: "teleport" }] }],
      }),
    ).toThrow(SuiteValidationError);
  });
});
