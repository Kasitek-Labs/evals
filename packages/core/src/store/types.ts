import type {
  AnnotationRecord,
  BaselineRecord,
  DatasetRecord,
  ProfileDeploymentRecord,
  RegressionRecord,
  RunSummary,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteSnapshotRecord,
  TaskHygieneReport,
  TrialResult,
} from "@kasitek/evals-contracts";

export interface RunFilter {
  profileId?: string;
  suiteId?: string;
  targetId?: string;
  experimentId?: string;
  status?: StoredRunRecord["status"];
  limit?: number;
}

export interface BaselineFilter {
  profileId?: string;
  suiteId?: string;
  activeOnly?: boolean;
  limit?: number;
}

export interface RegressionFilter {
  baselineRunId?: string;
  candidateRunId?: string;
  taskId?: string;
  status?: RegressionRecord["status"];
  limit?: number;
}

export interface AnnotationFilter {
  runId?: string;
  taskId?: string;
  trial?: number;
  limit?: number;
}

export interface ProfileDeploymentFilter {
  profileId?: string;
  connectionId?: string;
  status?: ProfileDeploymentRecord["status"];
  limit?: number;
}

export interface HygieneFilter {
  profileId?: string;
  suiteId?: string;
}

export interface SetBaselineInput {
  scopeKey: string;
  profileId?: string;
  suiteId: string;
  runId: string;
  label: string;
  note?: string;
  approvedBy?: string;
}

export interface SaveAnnotationInput {
  resultId: string;
  runId: string;
  taskId: string;
  trial: number;
  label: AnnotationRecord["label"];
  failureTag?: string;
  note?: string;
  reviewer?: string;
}

import type { StoredProviderConfig, StoredWebSearchCredential } from "../secrets.js";
import type { StoredMcpConnectionConfig } from "../mcp-connections.js";
import type { StoredToolConfig } from "../tool-configs.js";

export interface EvalStore {
  init(): Promise<void>;
  saveSuiteSnapshot(record: SuiteSnapshotRecord): Promise<void>;
  getSuiteSnapshot(suiteHash: string): Promise<SuiteSnapshotRecord | undefined>;
  saveRun(record: StoredRunRecord): Promise<void>;
  saveTrial(trial: TrialResult): Promise<void>;
  finalizeRun(runId: string, summary: RunSummary): Promise<void>;
  getRun(runId: string): Promise<StoredRunRecord | undefined>;
  listRuns(filter?: RunFilter): Promise<StoredRunRecord[]>;
  getSummary(runId: string): Promise<RunSummary | undefined>;
  listTrials(runId: string): Promise<TrialResult[]>;
  setBaseline(input: SetBaselineInput): Promise<BaselineRecord>;
  getActiveBaseline(scopeKey: string): Promise<BaselineRecord | undefined>;
  listBaselines(filter?: BaselineFilter): Promise<BaselineRecord[]>;
  saveRegression(record: RegressionRecord): Promise<void>;
  listRegressions(filter?: RegressionFilter): Promise<RegressionRecord[]>;
  updateRegression(id: string, status: RegressionRecord["status"], note?: string): Promise<RegressionRecord | undefined>;
  saveAnnotation(input: SaveAnnotationInput): Promise<AnnotationRecord>;
  listAnnotations(filter?: AnnotationFilter): Promise<AnnotationRecord[]>;
  hygiene(filter?: HygieneFilter): Promise<TaskHygieneReport>;
  saveDataset(record: DatasetRecord): Promise<void>;
  listDatasets(): Promise<DatasetRecord[]>;
  saveAgentProfile(record: StoredAgentProfile): Promise<void>;
  getAgentProfile(profileId: string, revision?: number): Promise<StoredAgentProfile | undefined>;
  listAgentProfiles(): Promise<StoredAgentProfile[]>;
  saveProfileDeployment(record: ProfileDeploymentRecord): Promise<void>;
  listProfileDeployments(filter?: ProfileDeploymentFilter): Promise<ProfileDeploymentRecord[]>;
  saveProviderConfig(record: StoredProviderConfig): Promise<void>;
  getProviderConfig(id: string): Promise<StoredProviderConfig | undefined>;
  listProviderConfigs(): Promise<StoredProviderConfig[]>;
  deleteProviderConfig(id: string): Promise<boolean>;
  saveToolConfig(record: StoredToolConfig): Promise<void>;
  getToolConfig(id: string): Promise<StoredToolConfig | undefined>;
  listToolConfigs(): Promise<StoredToolConfig[]>;
  deleteToolConfig(id: string): Promise<boolean>;
  saveWebSearchCredential(record: StoredWebSearchCredential): Promise<void>;
  getWebSearchCredential(provider: string): Promise<StoredWebSearchCredential | undefined>;
  listWebSearchCredentials(): Promise<StoredWebSearchCredential[]>;
  deleteWebSearchCredential(provider: string): Promise<boolean>;
  saveMcpConnectionConfig(record: StoredMcpConnectionConfig): Promise<void>;
  getMcpConnectionConfig(id: string): Promise<StoredMcpConnectionConfig | undefined>;
  listMcpConnectionConfigs(): Promise<StoredMcpConnectionConfig[]>;
  deleteMcpConnectionConfig(id: string): Promise<boolean>;
  close(): void | Promise<void>;
}

export function resultIdFor(runId: string, taskId: string, trial: number): string {
  return `${runId}:${taskId}:${trial}`;
}
