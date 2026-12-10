import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { LocalArtifactStore } from "../src/artifacts/local.js";
import {
  exportProfileBundle,
  importProfileBundle,
  type ProfileBundleManifest,
} from "../src/profile-bundle.js";
import { SqliteEvalStore } from "../src/store/sqlite.js";

const REFUND = "# Refund policy\n\nCustomers can request a refund within 30 days.\n";
const SHIPPING = "# Shipping policy\n\nStandard shipping takes 3-5 business days.\n";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function manifestFor(profileId = "faq-agent", overrides: Partial<ProfileBundleManifest> = {}): ProfileBundleManifest {
  return {
    bundleSchemaVersion: "1.0",
    profile: {
      schemaVersion: "1.0",
      id: profileId,
      title: "FAQ Agent",
      agent: {
        name: "Eval · FAQ Agent",
        instructions: "Answer from the policy library.",
        model: { model: "openrouter/free" },
        knowledgeBases: [{
          name: "Eval FAQ policies",
          documents: [
            "documents/Eval FAQ policies/refund-policy.md",
            "documents/Eval FAQ policies/shipping-policy.md",
          ],
        }],
      },
    },
    credentials: [{ name: "support_api_key", label: "Support API key", required: false, target: "agent.tools[support].credentials.apiKey" }],
    requires: { features: ["knowledge_bases"] },
    ...overrides,
  };
}

async function writeBundle(
  dir: string,
  manifest: ProfileBundleManifest,
  docs: Map<string, string>,
): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  const lines: string[] = [];
  for (const [path, content] of [...docs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const destination = join(dir, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, content, "utf8");
    lines.push(`${sha256(content)}  ${path}`);
  }
  await writeFile(join(dir, "checksums.sha256"), `${lines.join("\n")}\n`, "utf8");
  return dir;
}

function faqDocs(refund = REFUND): Map<string, string> {
  return new Map([
    ["documents/Eval FAQ policies/refund-policy.md", refund],
    ["documents/Eval FAQ policies/shipping-policy.md", SHIPPING],
  ]);
}

async function stores() {
  const dir = await mkdtemp(join(tmpdir(), "evals-bundle-"));
  const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
  await store.init();
  return { dir, store, artifacts: new LocalArtifactStore(join(dir, "results")) };
}

describe("profile bundles", () => {
  it("imports a folder bundle and exports it back byte-identically", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const bundleDir = await writeBundle(join(dir, "src"), manifestFor(), faqDocs());
      const imported = await importProfileBundle(store, artifacts, bundleDir);
      expect(imported.createdRevision).toBe(true);
      expect(imported.profile.revision).toBe(1);
      expect(imported.importedDocuments).toBe(2);
      const refs = imported.profile.agent.knowledgeBases?.[0]?.documents ?? [];
      expect(refs.map((doc) => doc.sha256).sort()).toEqual([sha256(REFUND), sha256(SHIPPING)].sort());
      expect(refs[0]?.mimeType).toBe("text/markdown");
      expect(Buffer.from(await artifacts.get(refs[0]!.artifactKey)).toString()).toBe(REFUND);

      const exportedDir = join(dir, "exported");
      const exported = await exportProfileBundle(store, artifacts, "faq-agent", exportedDir);
      expect(exported.files).toContain("manifest.json");
      expect(await readFile(join(exportedDir, "documents/Eval FAQ policies/refund-policy.md"), "utf8")).toBe(REFUND);

      const second = await stores();
      try {
        const reimported = await importProfileBundle(second.store, second.artifacts, exportedDir);
        expect(reimported.profile.contentHash).toBe(imported.profile.contentHash);
        expect(reimported.profile.revision).toBe(1);
      } finally {
        second.store.close();
      }
    } finally {
      store.close();
    }
  });

  it("round-trips through zip and accepts raw zip bytes", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const bundleDir = await writeBundle(join(dir, "src"), manifestFor(), faqDocs());
      await importProfileBundle(store, artifacts, bundleDir);
      const zipPath = join(dir, "faq.bundle.zip");
      await exportProfileBundle(store, artifacts, "faq-agent", zipPath);

      const other = await stores();
      try {
        const byPath = await importProfileBundle(other.store, other.artifacts, zipPath);
        expect(byPath.profile.id).toBe("faq-agent");
        const bytes = new Uint8Array(await readFile(zipPath));
        const byBytes = await importProfileBundle(other.store, other.artifacts, bytes);
        expect(byBytes.createdRevision).toBe(false);
        expect(byBytes.profile.revision).toBe(byPath.profile.revision);
      } finally {
        other.store.close();
      }
    } finally {
      store.close();
    }
  });

  it("rejects tampered checksums, unsafe zip entries, and oversized bundles", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const bundleDir = await writeBundle(join(dir, "tampered"), manifestFor(), faqDocs());
      await writeFile(join(bundleDir, "documents/Eval FAQ policies/refund-policy.md"), "# tampered\n", "utf8");
      await expect(importProfileBundle(store, artifacts, bundleDir)).rejects.toThrow(/checksum mismatch/);

      const entries: Record<string, Uint8Array> = {
        "manifest.json": Buffer.from(JSON.stringify(manifestFor()), "utf8"),
        "../evil.md": Buffer.from("evil", "utf8"),
      };
      await expect(importProfileBundle(store, artifacts, zipSync(entries))).rejects.toThrow(/unsafe bundle path/);

      const goodDir = await writeBundle(join(dir, "src"), manifestFor(), faqDocs());
      await expect(importProfileBundle(store, artifacts, goodDir, {
        limits: { maxFiles: 10, maxTotalBytes: 10, maxFileBytes: 5 },
      })).rejects.toThrow(/too large/);
    } finally {
      store.close();
    }
  });

  it("dedupes documents across profiles and only revises on content change", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const first = await writeBundle(join(dir, "a"), manifestFor("faq-agent"), faqDocs());
      await importProfileBundle(store, artifacts, first);
      const again = await importProfileBundle(store, artifacts, first);
      expect(again.createdRevision).toBe(false);
      expect(again.profile.revision).toBe(1);

      const secondManifest = manifestFor("support-agent");
      secondManifest.profile.title = "Support Agent";
      secondManifest.profile.agent.name = "Support Agent";
      const secondDocs = new Map([
        ["documents/Eval FAQ policies/refund-policy.md", REFUND],
        ["documents/Eval FAQ policies/returns.md", "# Returns\nChanged within 30 days.\n"],
      ]);
      secondManifest.profile.agent.knowledgeBases = [{
        name: "Eval FAQ policies",
        documents: [...secondDocs.keys()],
      }];
      const second = await writeBundle(join(dir, "b"), secondManifest, secondDocs);
      await importProfileBundle(store, artifacts, second);
      const documentKeys = await artifacts.list("documents");
      expect(documentKeys.length).toBe(3);

      const changed = await writeBundle(join(dir, "a2"), manifestFor("faq-agent"), faqDocs("# Refund policy\n\nChanged.\n"));
      const revised = await importProfileBundle(store, artifacts, changed);
      expect(revised.createdRevision).toBe(true);
      expect(revised.profile.revision).toBe(2);
    } finally {
      store.close();
    }
  });

  it("rejects credential values on import and export", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const manifest = manifestFor();
      manifest.profile.agent.tools = [{ name: "search", credentials: { apiKey: "sk-live-supersecret" } }] as never;
      const bundleDir = await writeBundle(join(dir, "secret"), manifest, faqDocs());
      await expect(importProfileBundle(store, artifacts, bundleDir)).rejects.toThrow(/credential value found/);

      const clean = await writeBundle(join(dir, "clean"), manifestFor(), faqDocs());
      const imported = await importProfileBundle(store, artifacts, clean);
      await store.saveAgentProfile({
        ...imported.profile,
        revision: 2,
        agent: {
          ...imported.profile.agent,
          tools: [{ name: "search", token: "live-token-value" }] as never,
        },
      });
      await expect(exportProfileBundle(store, artifacts, "faq-agent", join(dir, "out"))).rejects.toThrow(/credential value found/);
    } finally {
      store.close();
    }
  });

  it("imports a bare profile JSON with inline text documents", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const raw = {
        schemaVersion: "1.0",
        id: "tiny-agent",
        title: "Tiny Agent",
        agent: {
          name: "Tiny",
          instructions: "Be helpful.",
          model: { model: "openrouter/free" },
          knowledgeBases: [{ name: "Notes", documents: [{ name: "note.md", content: "# Note\nBe helpful.\n" }] }],
        },
      };
      const path = join(dir, "tiny.json");
      await writeFile(path, JSON.stringify(raw), "utf8");
      const imported = await importProfileBundle(store, artifacts, path);
      expect(imported.profile.id).toBe("tiny-agent");
      const ref = imported.profile.agent.knowledgeBases?.[0]?.documents[0];
      expect(ref?.name).toBe("note.md");
      expect(Buffer.from(await artifacts.get(ref!.artifactKey)).toString()).toBe("# Note\nBe helpful.\n");
    } finally {
      store.close();
    }
  });

  it("migrates workspace profile files idempotently and revises on document change", async () => {
    const { dir, store, artifacts } = await stores();
    try {
      const profilesDir = join(dir, "profiles");
      await mkdir(join(profilesDir, "fixtures", "notes"), { recursive: true });
      await writeFile(join(profilesDir, "fixtures", "notes", "a.md"), "# A\n", "utf8");
      await writeFile(join(profilesDir, "fixtures", "notes", "b.md"), "# B\n", "utf8");
      const fileProfile = {
        schemaVersion: "1.0",
        id: "file-agent",
        title: "File Agent",
        agent: {
          name: "File Agent",
          instructions: "Help.",
          model: { model: "openrouter/free" },
          knowledgeBases: [{ name: "Notes", documents: ["fixtures/notes/*.md"] }],
        },
      };
      await writeFile(join(profilesDir, "file-agent.json"), JSON.stringify(fileProfile), "utf8");
      await writeFile(join(profilesDir, "broken.json"), "{nope", "utf8");

      const { importFileProfiles } = await import("../src/profile-bundle.js");
      const first = await importFileProfiles(store, artifacts, profilesDir);
      expect(first.profiles.map((p) => p.id)).toEqual(["file-agent"]);
      expect(first.revisionsCreated).toBe(1);
      expect(first.errors).toEqual([{ file: "broken.json", message: expect.stringMatching(/JSON|parse|Unexpected/) }]);
      const docs = first.profiles[0]?.agent.knowledgeBases?.[0]?.documents.map((d) => d.name);
      expect(docs).toEqual(["a.md", "b.md"]);

      const second = await importFileProfiles(store, artifacts, profilesDir);
      expect(second.revisionsCreated).toBe(0);
      expect(second.profiles[0]?.revision).toBe(1);

      await writeFile(join(profilesDir, "fixtures", "notes", "a.md"), "# A changed\n", "utf8");
      const third = await importFileProfiles(store, artifacts, profilesDir);
      expect(third.revisionsCreated).toBe(1);
      expect(third.profiles[0]?.revision).toBe(2);
    } finally {
      store.close();
    }
  });

  it("preserves web search and MCP references (without secrets) through import and export", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evals-bundle-webmcp-"));
    const store = new SqliteEvalStore({ path: join(dir, "evals.db") });
    await store.init();
    const artifacts = new LocalArtifactStore(join(dir, "results"));
    try {
      const manifest = manifestFor("web-agent");
      manifest.profile.agent = {
        ...manifest.profile.agent,
        builtinTools: ["web_search", "web_fetch"],
        webSearchProvider: "tavily",
        toolConfigIds: ["tool-cfg-1"],
        mcpConnectionConfigIds: ["mcp-cfg-1"],
        mcpCatalogueIds: ["linear"],
      };
      const docs = new Map([
        ["documents/Eval FAQ policies/refund-policy.md", REFUND],
        ["documents/Eval FAQ policies/shipping-policy.md", SHIPPING],
      ]);
      const bundleDir = join(dir, "bundle");
      await writeBundle(bundleDir, manifest, docs);
      const imported = await importProfileBundle(store, artifacts, bundleDir);
      expect(imported.profile.agent.webSearchProvider).toBe("tavily");
      expect(imported.profile.agent.builtinTools).toEqual(["web_search", "web_fetch"]);
      expect(imported.profile.agent.toolConfigIds).toEqual(["tool-cfg-1"]);
      expect(imported.profile.agent.mcpConnectionConfigIds).toEqual(["mcp-cfg-1"]);
      expect(imported.profile.agent.mcpCatalogueIds).toEqual(["linear"]);

      const outDir = join(dir, "out");
      await exportProfileBundle(store, artifacts, "web-agent", outDir);
      const exported = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8")) as ProfileBundleManifest;
      expect(exported.profile.agent.webSearchProvider).toBe("tavily");
      expect(exported.profile.agent.mcpConnectionConfigIds).toEqual(["mcp-cfg-1"]);
      expect(exported.profile.agent.mcpCatalogueIds).toEqual(["linear"]);
      expect(exported.profile.agent.toolConfigIds).toEqual(["tool-cfg-1"]);
    } finally {
      store.close();
    }
  });
});
