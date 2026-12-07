import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Bot, Plus, X } from "lucide-react";
import type { ApiAgent } from "../../../shared/types";
import { api, errorMessage, shortId } from "../api";
import { EmptyState, ErrorBox, Loading } from "../components";

type Mode = "form" | "json";
type Json = Record<string, any>;

interface AgentConfig {
  program: { id: string; version: string };
  executionKind: string;
  instructions: string;
  model: {
    selection:
      | { kind: "organization_default" }
      | { kind: "connection"; connectionId: string; modelId: string };
    maxCostMicros: number | null;
    maxInputBytes: number;
    maxOutputTokens: number;
    maxDurationSeconds: number;
  };
  sourceRevisionIds: string[];
  connectedToolBindingIds: string[];
  productBindings: unknown[];
  retrievalProfile:
    | { kind: "lexical-v1" }
    | { kind: "hybrid-v1"; embeddingRelease: string };
  memory: { enabled: boolean };
  context:
    | { mode: "automatic" }
    | { maxInputTokens: number; compactAtTokens: number };
  tools: string[];
  skillIds: string[];
  capabilities: Json;
}

const defaultConfiguration: AgentConfig = {
  program: { id: "tool-directed", version: "1" },
  executionKind: "business",
  instructions: "Answer from approved knowledge only. Do not invent business facts.",
  model: {
    selection: { kind: "organization_default" },
    maxCostMicros: null,
    maxInputBytes: 16384,
    maxOutputTokens: 4096,
    maxDurationSeconds: 120,
  },
  sourceRevisionIds: [],
  connectedToolBindingIds: [],
  productBindings: [],
  retrievalProfile: { kind: "lexical-v1" },
  memory: { enabled: false },
  context: { mode: "automatic" },
  tools: [],
  skillIds: [],
  capabilities: {
    delegation: { enabled: false },
    sandbox: { enabled: false },
    businessActions: { enabled: false },
    workflows: { enabled: false },
    schedules: { enabled: false },
  },
};

const toolOptions = [
  { id: "knowledge.search", label: "Knowledge search" },
  { id: "knowledge.read", label: "Knowledge read" },
  { id: "memory.search", label: "Memory search" },
  { id: "memory.read", label: "Memory read" },
  { id: "memory.propose", label: "Memory propose" },
  { id: "artifact.create", label: "Create artifacts" },
  { id: "agents.delegate", label: "Delegate" },
];

function freshConfig(): AgentConfig {
  return JSON.parse(JSON.stringify(defaultConfiguration)) as AgentConfig;
}

function normalize(value: Json): AgentConfig {
  const base = freshConfig();
  return {
    ...base,
    ...value,
    program: { ...base.program, ...(value.program ?? {}) },
    model: { ...base.model, ...(value.model ?? {}) },
    retrievalProfile: value.retrievalProfile ?? base.retrievalProfile,
    memory: { ...base.memory, ...(value.memory ?? {}) },
    context: value.context ?? base.context,
    tools: Array.isArray(value.tools) ? value.tools.filter((item): item is string => typeof item === "string") : [],
    sourceRevisionIds: Array.isArray(value.sourceRevisionIds)
      ? value.sourceRevisionIds.filter((item): item is string => typeof item === "string")
      : [],
    connectedToolBindingIds: Array.isArray(value.connectedToolBindingIds)
      ? value.connectedToolBindingIds
      : [],
    productBindings: Array.isArray(value.productBindings) ? value.productBindings : [],
    skillIds: Array.isArray(value.skillIds) ? value.skillIds : [],
    capabilities: value.capabilities && typeof value.capabilities === "object"
      ? value.capabilities
      : base.capabilities,
  };
}

interface ApiKnowledgeSource {
  id: string;
  title: string;
  state: string;
  revisionId: string;
}

export function ApiAgentsPanel({
  sandboxId,
  onAgentChanged,
}: {
  sandboxId: string;
  onAgentChanged: () => void;
}) {
  const [agents, setAgents] = useState<ApiAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("form");
  const [config, setConfig] = useState<AgentConfig>(freshConfig);
  const [configJson, setConfigJson] = useState(() =>
    JSON.stringify(defaultConfiguration, null, 2));
  const [sources, setSources] = useState<ApiKnowledgeSource[] | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [form, setForm] = useState({
    name: "",
    purpose: "",
    instructions: defaultConfiguration.instructions,
  });

  useEffect(() => {
    let cancelled = false;
    api<{ agents: ApiAgent[] }>(`/api/sandboxes/${encodeURIComponent(sandboxId)}/api-agents`)
      .then((value) => { if (!cancelled) { setAgents(value.agents); setError(null); } })
      .catch((value) => { if (!cancelled) setError(errorMessage(value)); });
    return () => { cancelled = true; };
  }, [sandboxId, refresh]);

  useEffect(() => {
    let cancelled = false;
    api<{ sources: ApiKnowledgeSource[] }>(`/api/sandboxes/${encodeURIComponent(sandboxId)}/knowledge-sources`)
      .then((value) => { if (!cancelled) { setSources(value.sources); setSourcesError(null); } })
      .catch((value) => { if (!cancelled) { setSources([]); setSourcesError(errorMessage(value)); } });
    return () => { cancelled = true; };
  }, [sandboxId]);

  function openCreate() {
    const initial = freshConfig();
    setForm({
      name: "",
      purpose: "",
      instructions: initial.instructions,
    });
    setConfig(initial);
    setConfigJson(JSON.stringify(initial, null, 2));
    setMode("form");
    setFormError(null);
    setOpen(true);
  }

  function updateConfig(patch: Partial<AgentConfig>) {
    setConfig((current) => ({ ...current, ...patch }));
  }

  function toggleSource(revisionId: string) {
    setConfig((current) => ({
      ...current,
      sourceRevisionIds: current.sourceRevisionIds.includes(revisionId)
        ? current.sourceRevisionIds.filter((id) => id !== revisionId)
        : [...current.sourceRevisionIds, revisionId],
    }));
  }

  function toggleTool(id: string) {
    setConfig((current) => {
      const enabled = !current.tools.includes(id);
      return {
        ...current,
        tools: enabled
          ? [...current.tools, id]
          : current.tools.filter((tool) => tool !== id),
        memory: {
          enabled: current.memory.enabled || (enabled && id.startsWith("memory.")),
        },
      };
    });
  }

  function switchMode(next: Mode) {
    if (next === mode) return;
    setFormError(null);
    if (next === "json") {
      const current = { ...config, instructions: form.instructions.trim() };
      setConfigJson(JSON.stringify(current, null, 2));
      setMode("json");
      return;
    }
    try {
      const parsed = JSON.parse(configJson || "{}") as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("configuration must be a JSON object");
      }
      const normalized = normalize(parsed as Json);
      setConfig(normalized);
      if (normalized.instructions.trim()) {
        setForm((current) => ({ ...current, instructions: normalized.instructions }));
      }
      setMode("form");
    } catch (value) {
      setFormError(errorMessage(value));
    }
  }

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (creating) return;
    if (!form.name.trim()) {
      setFormError("Name is required");
      return;
    }
    let base: AgentConfig;
    let instructions: string;
    try {
      if (mode === "json") {
        const parsed = JSON.parse(configJson || "{}") as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("configuration must be a JSON object");
        }
        base = normalize(parsed as Json);
        instructions = String(base.instructions ?? "").trim();
      } else {
        base = config;
        instructions = form.instructions.trim();
      }
    } catch (value) {
      setFormError(errorMessage(value));
      return;
    }
    if (!instructions) {
      setFormError("Instructions are required");
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      await api(`/api/sandboxes/${encodeURIComponent(sandboxId)}/api-agents`, {
        method: "POST",
        body: JSON.stringify({
          name: form.name.trim(),
          purpose: form.purpose.trim() || undefined,
          instructions,
          configuration: { ...base, instructions },
          publish: true,
        }),
      });
      setOpen(false);
      setRefresh((value) => value + 1);
      onAgentChanged();
    } catch (value) {
      setFormError(errorMessage(value));
    } finally {
      setCreating(false);
    }
  }

  if (error && !agents) return <ErrorBox message={error} />;
  if (!agents) return <Loading label="Loading API agents" />;

  const extraTools = config.tools.filter((tool) => !toolOptions.some((option) => option.id === tool));
  const modelKind = config.model.selection.kind;
  const contextMode = "mode" in config.context ? "automatic" : "custom";
  const retrievalKind = config.retrievalProfile.kind;

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>API agents</h2>
            <p className="muted">Created and configured through the application API.</p>
          </div>
          <button className="button" onClick={openCreate}><Plus size={15} /> New agent</button>
        </div>
        {error && <ErrorBox message={error} />}
        {agents.length === 0 ? (
          <EmptyState
            title="No API agents yet"
            action={<button className="button" onClick={openCreate}><Plus size={15} /> New agent</button>}
          />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr><th>Agent</th><th>Version</th><th>Draft</th><th>Ref</th><th></th></tr>
              </thead>
              <tbody>
                {agents.map((agent) => (
                  <tr key={agent.id}>
                    <td>
                      <div className="agent-cell"><Bot size={15} /><span>{agent.name}</span></div>
                      <span className="muted small mono">{shortId(agent.id)}</span>
                    </td>
                    <td className="mono">{agent.version ? `v${agent.version.number}` : "—"}</td>
                    <td className="mono">{agent.draftRevision || "—"}</td>
                    <td className="mono muted">{agent.agentRefId ? shortId(agent.agentRefId) : "—"}</td>
                    <td>
                      {agent.agentRefId ? (
                        <Link className="button ghost" to={`/sandboxes/${sandboxId}/chat/${agent.agentRefId}`}>Open</Link>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {open && (
        <div className="modal-backdrop" onClick={(event) => { if (event.target === event.currentTarget && !creating) setOpen(false); }}>
          <section className="modal profile-modal" role="dialog" aria-modal="true" aria-labelledby="api-agent-title">
            <div className="modal-head">
              <div>
                <div className="eyebrow">Application API</div>
                <h2 id="api-agent-title">New API agent</h2>
              </div>
              <div className="profile-view-toggle">
                <button type="button" className={mode === "form" ? "active" : ""} onClick={() => switchMode("form")} disabled={creating}>Form</button>
                <button type="button" className={mode === "json" ? "active" : ""} onClick={() => switchMode("json")} disabled={creating}>JSON</button>
              </div>
              <button className="icon-button" onClick={() => setOpen(false)} disabled={creating} aria-label="Close"><X size={17} /></button>
            </div>
            <form onSubmit={create}>
              <div className="modal-body">
                <label className="field">
                  <span className="field-label">Name</span>
                  <input className="input" value={form.name} onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))} placeholder="Support API agent" autoFocus disabled={creating} />
                </label>
                <label className="field">
                  <span className="field-label">Purpose</span>
                  <input className="input" value={form.purpose} onChange={(event) => setForm((current) => ({ ...current, purpose: event.target.value }))} placeholder="Answer customer questions" disabled={creating} />
                  <span className="field-hint">Optional. Shown to the agent as identity context.</span>
                </label>

                {mode === "form" ? (
                  <>
                    <label className="field">
                      <span className="field-label">Instructions</span>
                      <textarea className="textarea" value={form.instructions} onChange={(event) => setForm((current) => ({ ...current, instructions: event.target.value }))} rows={3} disabled={creating} />
                    </label>

                    <label className="field">
                      <span className="field-label">Model</span>
                      <select
                        className="select"
                        value={modelKind}
                        onChange={(event) => updateConfig({
                          model: {
                            ...config.model,
                            selection: event.target.value === "connection"
                              ? { kind: "connection", connectionId: "", modelId: "" }
                              : { kind: "organization_default" },
                          },
                        })}
                        disabled={creating}
                      >
                        <option value="organization_default">Organization default</option>
                        <option value="connection">Connection</option>
                      </select>
                    </label>
                    {config.model.selection.kind === "connection" && (
                      <div className="config-grid">
                        <label className="field">
                          <span className="field-label">Connection ID</span>
                          <input
                            className="input mono"
                            value={config.model.selection.connectionId}
                            onChange={(event) => updateConfig({
                              model: {
                                ...config.model,
                                selection: {
                                  ...config.model.selection as { kind: "connection"; connectionId: string; modelId: string },
                                  connectionId: event.target.value,
                                },
                              },
                            })}
                            disabled={creating}
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Model ID</span>
                          <input
                            className="input mono"
                            value={config.model.selection.modelId}
                            onChange={(event) => updateConfig({
                              model: {
                                ...config.model,
                                selection: {
                                  ...config.model.selection as { kind: "connection"; connectionId: string; modelId: string },
                                  modelId: event.target.value,
                                },
                              },
                            })}
                            disabled={creating}
                          />
                        </label>
                      </div>
                    )}

                    <div className="field">
                      <span className="field-label">Tools</span>
                      <div className="profile-config-checks">
                        {[...toolOptions, ...extraTools.map((id) => ({ id, label: id }))].map((tool) => (
                          <label className="check-row" key={tool.id}>
                            <input type="checkbox" checked={config.tools.includes(tool.id)} onChange={() => toggleTool(tool.id)} disabled={creating} />
                            <span>{tool.label}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    <label className="check-row">
                      <input type="checkbox" checked={config.memory.enabled} onChange={(event) => updateConfig({ memory: { enabled: event.target.checked } })} disabled={creating} />
                      <span>Enable memory</span>
                    </label>

                    <div className="field">
                      <span className="field-label">Knowledge</span>
                      {sourcesError ? (
                        <span className="field-hint">{sourcesError}</span>
                      ) : sources === null ? (
                        <span className="field-hint">Loading sources…</span>
                      ) : sources.length === 0 ? (
                        <span className="field-hint">No approved sources in this workspace.</span>
                      ) : (
                        <div className="profile-config-checks">
                          {sources.map((source) => (
                            <label className="check-row" key={source.id}>
                              <input
                                type="checkbox"
                                checked={config.sourceRevisionIds.includes(source.revisionId)}
                                onChange={() => toggleSource(source.revisionId)}
                                disabled={creating || source.state !== "active"}
                              />
                              <span>{source.title}{source.state !== "active" ? ` (${source.state})` : ""}</span>
                            </label>
                          ))}
                        </div>
                      )}
                      <span className="field-hint">Approved knowledge from the environment workspace.</span>
                    </div>

                    <div className="config-grid">
                      <label className="field">
                        <span className="field-label">Context</span>
                        <select
                          className="select"
                          value={contextMode}
                          onChange={(event) => updateConfig({
                            context: event.target.value === "automatic" ? { mode: "automatic" } : { maxInputTokens: 16384, compactAtTokens: 12000 },
                          })}
                          disabled={creating}
                        >
                          <option value="automatic">Automatic</option>
                          <option value="custom">Custom</option>
                        </select>
                      </label>
                      <label className="field">
                        <span className="field-label">Retrieval</span>
                        <select
                          className="select"
                          value={retrievalKind}
                          onChange={(event) => updateConfig({
                            retrievalProfile: event.target.value === "hybrid-v1"
                              ? { kind: "hybrid-v1", embeddingRelease: "" }
                              : { kind: "lexical-v1" },
                          })}
                          disabled={creating}
                        >
                          <option value="lexical-v1">Lexical</option>
                          <option value="hybrid-v1">Hybrid</option>
                        </select>
                      </label>
                    </div>
                    {contextMode === "custom" && (
                      <div className="config-grid">
                        <label className="field">
                          <span className="field-label">Max input tokens</span>
                          <input
                            className="input mono"
                            type="number"
                            min={1}
                            value={"maxInputTokens" in config.context ? config.context.maxInputTokens : 16384}
                            onChange={(event) => updateConfig({
                              context: {
                                maxInputTokens: Number(event.target.value),
                                compactAtTokens: "maxInputTokens" in config.context ? config.context.compactAtTokens : 12000,
                              },
                            })}
                            disabled={creating}
                          />
                        </label>
                        <label className="field">
                          <span className="field-label">Compact at tokens</span>
                          <input
                            className="input mono"
                            type="number"
                            min={1}
                            value={"maxInputTokens" in config.context ? config.context.compactAtTokens : 12000}
                            onChange={(event) => updateConfig({
                              context: {
                                maxInputTokens: "maxInputTokens" in config.context ? config.context.maxInputTokens : 16384,
                                compactAtTokens: Number(event.target.value),
                              },
                            })}
                            disabled={creating}
                          />
                        </label>
                      </div>
                    )}
                    {retrievalKind === "hybrid-v1" && (
                      <label className="field">
                        <span className="field-label">Embedding release</span>
                        <input
                          className="input mono"
                          value={config.retrievalProfile.kind === "hybrid-v1" ? config.retrievalProfile.embeddingRelease : ""}
                          onChange={(event) => updateConfig({
                            retrievalProfile: { kind: "hybrid-v1", embeddingRelease: event.target.value },
                          })}
                          disabled={creating}
                        />
                      </label>
                    )}
                    <p className="field-hint">Capabilities, product bindings and advanced limits stay in JSON.</p>
                  </>
                ) : (
                  <label className="field">
                    <span className="field-label">Configuration</span>
                    <textarea className="textarea mono json-editor" value={configJson} onChange={(event) => setConfigJson(event.target.value)} rows={18} spellCheck={false} disabled={creating} />
                    <span className="field-hint">Full AgentConfiguration. Validated by the product before publish.</span>
                  </label>
                )}
                {formError && <ErrorBox message={formError} />}
              </div>
              <div className="modal-actions">
                <button className="button ghost" type="button" onClick={() => setOpen(false)} disabled={creating}>Cancel</button>
                <button className="button" type="submit" disabled={creating || !form.name.trim()}>
                  {creating ? "Creating…" : "Create agent"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </>
  );
}
