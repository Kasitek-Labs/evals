import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  runMemoryScenarioFixture,
  validateMemoryScenarioFixture,
} from "../packages/core/dist/memory-scenarios.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = process.argv[2] ?? "suites/memory/multi-session-scenarios.json";
const file = path.isAbsolute(target) ? target : path.join(root, target);
const fixture = JSON.parse(fs.readFileSync(file, "utf8"));
const problems = validateMemoryScenarioFixture(fixture);
if (problems.length > 0) {
  console.error(`memory scenario fixture invalid (${problems.length} issue(s)):`);
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
const summary = runMemoryScenarioFixture(fixture);
if (!summary.passed) {
  console.error(`memory scenario fixture target failed for ${fixture.id}`);
  for (const grade of summary.grades) {
    for (const failure of grade.failures) {
      console.error(`- ${grade.trialId}/${failure.stepId}: ${failure.message}`);
    }
  }
  process.exit(1);
}
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ ok: true, data: summary }, null, 2));
} else {
  console.log(
    `validated memory fixture ${summary.fixtureId}@${summary.version}: ` +
      `${summary.trials} trials, ${summary.steps} steps, ` +
      `${summary.positiveExtractionCases} positive / ${summary.negativeExtractionCases} negative / ` +
      `${summary.conflictingExtractionCases} conflicting extraction case(s)`,
  );
}
