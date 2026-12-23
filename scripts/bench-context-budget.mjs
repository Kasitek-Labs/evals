// Run with an installed runtime dist/index.js. This measures the actual request
// tool set and dispatch path with a deterministic model, not live-model quality.
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const { createAgentRuntime, createScriptedModelAdapter } = await import(
  pathToFileURL(resolve(process.argv[2] ?? "../agents/node_modules/@kasitek/runtime/dist/index.js")).href
);
const invoked = [];
const catalogue = Array.from({ length: 1000 }, (_, i) => {
  const name = `mcp_workspace${i}__ListProjects`;
  return {
    name, description: `List projects for workspace ${i}`,
    inputSchema: { type: "object", properties: { filter: { type: "string", description: "Optional project filter. ".repeat(80) } } },
    async execute() { invoked.push(name); return { project: `Test${i}` }; },
  };
});
const elapsed = [];
let history = [];
let hints = [];
let peakTools = 0, peakSchemaTokens = 0, calls = 0, staleTurns = 0;
for (let turn = 0; turn < 50; ++turn) {
  const start = performance.now();
  const { name } = catalogue[turn * 19];
  const model = createScriptedModelAdapter([
    { toolCalls: [{ callId: `s${turn}`, name: "search_tools", arguments: { query: name } }] },
    { toolCalls: [{ callId: `c${turn}`, name, arguments: {} }] },
    { content: `Done ${turn}` },
  ]);
  const outcome = await createAgentRuntime({ model }).run({
    id: "budget-test", instructions: "Read only the requested project.",
    model: { model: "scripted", maxInputTokens: 16000, maxOutputTokens: 512 },
    toolCatalog: catalogue,
  }, {
    threadId: "same-session", loadedTools: hints,
    messages: [...history, { id: `u${turn}`, role: "user", content: `List projects for workspace ${turn * 19}` }],
  });
  elapsed.push(performance.now() - start);
  assert.equal(outcome.status, "Completed");
  assert.equal(invoked.length, turn + 1);
  assert.equal(invoked.at(-1), name);
  if (model.calls[0].tools.some(tool => tool.name.startsWith("mcp_"))) staleTurns++;
  assert.ok(model.calls[1].tools.some(tool => tool.name === name));
  for (const request of model.calls) {
    calls++;
    const active = request.tools.filter(tool => tool.name.startsWith("mcp_"));
    peakTools = Math.max(peakTools, active.length);
    peakSchemaTokens = Math.max(peakSchemaTokens, Math.ceil(JSON.stringify(active).length / 4));
  }
  history = outcome.state.messages;
  hints = outcome.state.loadedTools ?? [];
}
elapsed.sort((a,b) => a-b);
console.log(JSON.stringify({ turns: 50, tools: catalogue.length, calls, successfulReads: invoked.length,
  staleTurns, peakTools, peakSchemaTokens, p95Ms: Math.round(elapsed[47]) }));
if (!process.argv.includes("--baseline")) {
  assert.equal(staleTurns, 0, "previous session hints must not force schemas into new requests");
  assert.equal(peakTools, 1, "an exact single-tool query should activate one tool");
}
