#!/usr/bin/env node
/**
 * Deterministic fake container CLI used only by `pnpm rehearse:environments`.
 *
 * It emulates the small Podman/Docker command surface the local container host
 * adapter uses and starts a loopback fake Nexus runtime for each `run` call.
 * It is a test double, never a production fallback: the real container
 * rehearsal uses an actual Podman/Docker engine instead.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const stateDir = process.env.EVALS_FAKE_PODMAN_STATE;
if (!stateDir) {
  console.error("fake-podman: EVALS_FAKE_PODMAN_STATE is required");
  process.exit(2);
}
const args = process.argv.slice(2);
for (const dir of ["containers", "networks", "volumes", "logs"]) {
  mkdirSync(join(stateDir, dir), { recursive: true });
}
appendFileSync(
  join(stateDir, "command-log.jsonl"),
  `${JSON.stringify({ at: new Date().toISOString(), args })}\n`,
);

const serverScript = join(dirname(fileURLToPath(import.meta.url)), "fake-nexus-server.mjs");
const failFlag = join(stateDir, "fail-rm");
const failVerifyFlag = join(stateDir, "fail-verify");

function optionValues(flag) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && index + 1 < args.length) values.push(args[index + 1]);
  }
  return values;
}

function labelsFromArgs() {
  const labels = {};
  for (const entry of optionValues("--label")) {
    const separator = entry.indexOf("=");
    if (separator > 0) labels[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return labels;
}

function matchesFilters(labels, filters) {
  for (const filter of filters) {
    if (!filter.startsWith("label=")) continue;
    const entry = filter.slice("label=".length);
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    const key = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    if (labels[key] !== value) return false;
  }
  return true;
}

function listState(kind) {
  const dir = join(stateDir, kind);
  const records = [];
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".json")) continue;
    try {
      records.push(JSON.parse(readFileSync(join(dir, file), "utf8")));
    } catch {
      // Ignore partial state files from an interrupted test double.
    }
  }
  return records;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function finish(code, stdout = "", stderr = "") {
  if (stdout) process.stdout.write(`${stdout}\n`);
  if (stderr) process.stderr.write(`${stderr}\n`);
  process.exit(code);
}

if (args[0] === "info") {
  finish(0, "fake container CLI 1.0");
}

function digestFromRef(ref) {
  return ref.includes("@") ? ref.split("@").pop() : ref;
}

if (args[0] === "image" && args[1] === "inspect") {
  const ref = args.at(-1) ?? "";
  const digest = digestFromRef(ref);
  if (!/^sha256:[a-f0-9]{64}$/i.test(digest ?? "")) finish(1, "", `no image digest for ${ref}`);
  if (args.includes("{{.Digest}}")) finish(0, digest);
  if (args.includes("{{json .RepoDigests}}")) finish(0, JSON.stringify([`${ref.split("@")[0]}@${digest}`]));
  finish(0, JSON.stringify([{ Digest: digest, RepoDigests: [`${ref.split("@")[0]}@${digest}`] }]));
}

if (args[0] === "inspect" && args[1] === "--type" && args[2] === "container") {
  const name = args.at(-1) ?? "";
  const path = join(stateDir, "containers", `${name}.json`);
  if (!existsSync(path)) finish(1, "", `no such container: ${name}`);
  const record = JSON.parse(readFileSync(path, "utf8"));
  const digest = record.digest ?? "";
  if (args.includes("{{.ImageDigest}}")) finish(0, digest);
  if (args.includes("{{.Image}}")) finish(0, `image-${digest.slice(-12)}`);
  finish(0, JSON.stringify([{ Name: name, Image: `image-${digest.slice(-12)}`, ImageDigest: digest }]));
}

if (args[0] === "network" && args[1] === "create") {
  const name = args.at(-1);
  writeFileSync(
    join(stateDir, "networks", `${name}.json`),
    JSON.stringify({ name, labels: labelsFromArgs(), createdAt: new Date().toISOString() }, null, 2),
  );
  finish(0, name);
}

if (args[0] === "network" && args[1] === "rm") {
  if (existsSync(failFlag)) finish(1, "", "network is in use by a running container");
  const name = args.at(-1);
  const path = join(stateDir, "networks", `${name}.json`);
  if (existsSync(path)) unlinkSync(path);
  finish(0, name);
}

if (args[0] === "network" && args[1] === "ls") {
  if (existsSync(failVerifyFlag)) finish(1, "", "daemon unreachable");
  const filters = optionValues("--filter");
  const names = listState("networks")
    .filter((record) => matchesFilters(record.labels ?? {}, filters))
    .map((record) => record.name);
  finish(0, names.join("\n"));
}

if (args[0] === "volume" && args[1] === "create") {
  const name = args.at(-1);
  writeFileSync(
    join(stateDir, "volumes", `${name}.json`),
    JSON.stringify({ name, labels: labelsFromArgs(), createdAt: new Date().toISOString() }, null, 2),
  );
  finish(0, name);
}

if (args[0] === "volume" && args[1] === "rm") {
  if (existsSync(failFlag)) finish(1, "", "volume is in use by a running container");
  const name = args.at(-1);
  const path = join(stateDir, "volumes", `${name}.json`);
  if (existsSync(path)) unlinkSync(path);
  finish(0, name);
}

if (args[0] === "volume" && args[1] === "ls") {
  if (existsSync(failVerifyFlag)) finish(1, "", "daemon unreachable");
  const filters = optionValues("--filter");
  const names = listState("volumes")
    .filter((record) => matchesFilters(record.labels ?? {}, filters))
    .map((record) => record.name);
  finish(0, names.join("\n"));
}

if (args[0] === "ps") {
  if (existsSync(failVerifyFlag)) finish(1, "", "daemon unreachable");
  const filters = optionValues("--filter");
  const lines = listState("containers")
    .filter((record) => matchesFilters(record.labels ?? {}, filters))
    .map((record) => `${record.pid} ${record.name}`);
  finish(0, lines.join("\n"));
}

if (args[0] === "run") {
  const name = optionValues("--name")[0];
  const publish = optionValues("--publish")[0] ?? "";
  const match = publish.match(/^127\.0\.0\.1:(\d+):\d+$/);
  if (!name || !match) finish(1, "", "fake-podman: run requires --name and a loopback --publish");
  const port = Number(match[1]);
  const envEntries = optionValues("--env");
  const containerEnv = {};
  for (const entry of envEntries) {
    const separator = entry.indexOf("=");
    if (separator > 0) containerEnv[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  const image = args.at(-1) ?? "";
  const digest = image.includes("@") ? image.split("@").pop() : image;
  const child = spawn(
    process.execPath,
    [serverScript],
    {
      detached: true,
      stdio: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        EVALS_FAKE_NEXUS_STATE: stateDir,
        EVALS_FAKE_NEXUS_PORT: String(port),
        EVALS_FAKE_NEXUS_DIGEST: digest ?? "sha256:unknown",
        EVALS_FAKE_NEXUS_API_KEY: containerEnv.SERVER_API_KEY ?? "",
        EVALS_FAKE_NEXUS_TENANT: containerEnv.SERVER_TENANT_ID ?? "eval-tenant",
        EVALS_FAKE_NEXUS_SCOPE: containerEnv.EVALS_SCOPE_ID ?? "",
      },
    },
  );
  child.unref();
  writeFileSync(
    join(stateDir, "containers", `${name}.json`),
    JSON.stringify(
      {
        name,
        pid: child.pid,
        port,
        image,
        digest,
        labels: labelsFromArgs(),
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  finish(0, String(child.pid ?? ""));
}

if (args[0] === "rm") {
  if (existsSync(failFlag)) finish(1, "", "device busy: container removal failed");
  const name = args.at(-1);
  const path = join(stateDir, "containers", `${name}.json`);
  if (existsSync(path)) {
    const record = JSON.parse(readFileSync(path, "utf8"));
    if (typeof record.pid === "number") {
      try {
        process.kill(record.pid, "SIGTERM");
      } catch {
        // Process already exited.
      }
      sleepSync(120);
      try {
        process.kill(record.pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
    unlinkSync(path);
  }
  finish(0, name);
}

finish(1, "", `fake-podman: unsupported command: ${args.join(" ")}`);
