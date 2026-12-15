import { describe, expect, it } from "vitest";
// @ts-expect-error - plain ESM verification script
import { findEngineBoundaryViolations, runtimeImportSpecifiers } from "../../../scripts/engine-boundary.mjs";

function files(entries: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(entries));
}

describe("EVL-02 engine entry boundary", () => {
  it("accepts a pure engine graph that only depends on contracts and pure grading helpers", () => {
    const result = findEngineBoundaryViolations({
      files: files({
        "packages/core/src/engine.ts": 'import { gradeTrial } from "./grader.js";\nexport const engine = { gradeTrial };\n',
        "packages/core/src/grader.ts": 'import { Ajv2020 } from "ajv";\nexport function gradeTrial() { return new Ajv2020(); }\n',
      }),
    });
    expect(result.violations).toEqual([]);
    expect(result.modules).toBe(2);
  });

  it("rejects transitive imports of workspace secrets", () => {
    const direct = findEngineBoundaryViolations({
      files: files({
        "packages/core/src/engine.ts": 'import { redact } from "./secrets.js";\nexport const engine = { redact };\n',
        "packages/core/src/secrets.ts": "export const redact = () => {};\n",
      }),
    });
    expect(direct.violations).toContainEqual(expect.objectContaining({ file: "packages/core/src/engine.ts" }));
    expect(direct.violations[0]?.reason).toContain("secrets");

    const transitive = findEngineBoundaryViolations({
      files: files({
        "packages/core/src/engine.ts": 'import { helper } from "./helper.js";\nexport const engine = { helper };\n',
        "packages/core/src/helper.ts": 'import { loadSecrets } from "./secrets.js";\nexport const helper = loadSecrets;\n',
        "packages/core/src/secrets.ts": "export const loadSecrets = () => {};\n",
      }),
    });
    expect(transitive.violations).toContainEqual(
      expect.objectContaining({ file: "packages/core/src/helper.ts", reason: expect.stringContaining("secrets") }),
    );
  });

  it("rejects process management and console UI routes in the engine graph", () => {
    const processResult = findEngineBoundaryViolations({
      files: files({
        "packages/core/src/engine.ts": 'import { spawn } from "node:child_process";\nexport const engine = { spawn };\n',
      }),
    });
    expect(processResult.violations).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining("node:child_process") }),
    );

    const envResult = findEngineBoundaryViolations({
      files: files({
        "packages/core/src/engine.ts": 'export const engine = () => process.env.DATABASE_URL;\n',
      }),
    });
    expect(envResult.violations).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining("process environment") }),
    );

    const uiResult = findEngineBoundaryViolations({
      files: files({
        "packages/core/src/engine.ts": 'export const engine = () => "/ui/api/v1/agents";\n',
      }),
    });
    expect(uiResult.violations).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining("console UI routes") }),
    );
  });

  it("ignores type-only imports when computing the runtime graph", () => {
    const specifiers = runtimeImportSpecifiers(
      'import type { Foo } from "./secrets.js";\nexport type { Bar } from "./oauth.js";\nimport { gradeTrial } from "./grader.js";\n',
    );
    expect(specifiers).toEqual(["./grader.js"]);
  });
});
