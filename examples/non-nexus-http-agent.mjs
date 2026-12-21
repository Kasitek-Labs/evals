#!/usr/bin/env node
// Minimal non-Nexus instrumented HTTP agent returning ATIF v2 evidence.
//
// Start this sample, then point an http-json target at /run:
//   node examples/non-nexus-http-agent.mjs
//   # in another shell (after pnpm build):
//   pnpm exec evals run suites/smoke/smoke.yaml --target <target-with-baseUrl> --no-db
//
// The payload shape is documented in docs/otlp-ingestion.md and validated by
// packages/targets/test/external-atif.test.ts; the golden response is stored
// in packages/targets/test/fixtures/external/atif-v2-response.json.
import http from "node:http";
import { readFile } from "node:fs/promises";

const port = Number(process.env.PORT ?? 4319);
const fixture = new URL(
  "../packages/targets/test/fixtures/external/atif-v2-response.json",
  import.meta.url,
);
const payload = await readFile(fixture, "utf8");

const server = http.createServer((request, response) => {
  if (request.method === "GET" && request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.method === "POST" && request.url === "/run") {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(payload);
    });
    return;
  }
  response.writeHead(404, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: "not found" }));
});
server.listen(port, "127.0.0.1", () => {
  console.log(`non-Nexus instrumented sample agent: http://127.0.0.1:${port}`);
});
