import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateMemoryReleaseGate,
  validateMemoryReleaseEvidence,
} from "../packages/core/dist/memory-release-evidence.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const options = { target: "evidence/memory-release/evidence.json", json: false, summaryOut: undefined };
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === "--json") options.json = true;
  else if (arg === "--summary-out") options.summaryOut = args[++index];
  else if (arg === "--gate") continue;
  else if (arg.startsWith("-")) {
    console.error(`Unknown option: ${arg}`);
    process.exit(2);
  } else options.target = arg;
}

const targetPath = path.isAbsolute(options.target)
  ? options.target
  : path.join(root, options.target);
let raw;
try {
  raw = JSON.parse(fs.readFileSync(targetPath, "utf8"));
} catch (error) {
  console.error(`Cannot read memory release evidence at ${targetPath}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const problems = validateMemoryReleaseEvidence(raw);
const gate = evaluateMemoryReleaseGate(raw);
if (options.summaryOut) {
  const summaryPath = path.isAbsolute(options.summaryOut)
    ? options.summaryOut
    : path.join(root, options.summaryOut);
  fs.writeFileSync(summaryPath, JSON.stringify(gate, null, 2) + "\n");
}
if (options.json) {
  console.log(JSON.stringify(gate, null, 2));
} else {
  console.log(
    `memory release gate ${gate.decision.toUpperCase()}: ${gate.packageName ?? "unknown"}@${gate.version ?? "unknown"} ` +
      `(deterministic: ${gate.deterministic.passed ? "pass" : "fail"}, model quality: ${gate.modelQuality.passed ? "pass" : "fail"})`,
  );
  if (problems.length > 0) {
    console.log(`schema validation problems (${problems.length}):`);
    for (const problem of problems) console.log(`- ${problem}`);
  }
  if (gate.blockers.length > 0) {
    console.log(`blockers (${gate.blockers.length}):`);
    for (const blocker of gate.blockers) {
      console.log(`- [${blocker.category}] ${blocker.code}: ${blocker.message}${blocker.caseId ? ` (case ${blocker.caseId})` : ""}`);
    }
  }
}
process.exit(gate.passed ? 0 : 1);
