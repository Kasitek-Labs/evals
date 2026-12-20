import type {
  AnnotationRecord,
  BaselineEvent,
  BaselineRecord,
  DatasetRecord,
  EvaluationEnvironmentFilter,
  EvaluationEnvironmentRecord,
  EnvironmentLeaseRecord,
  EnvironmentQuarantineRecord,
  ExternalOperationReceipt,
  GateVerdict,
  PlanExecutionRecord,
  ProfileDeploymentRecord,
  ProfileDraftRecord,
  ProfileLifecycleRecord,
  RegressionPlanRecord,
  RegressionRecord,
  RegressionTriageRecord,
  RegressionTriageUpdate,
  RunSummary,
  StoredAgentProfile,
  StoredRunRecord,
  SuiteSnapshotRecord,
  TaskHygieneReport,
  TrialResult,
  WorkspaceConnectionAuditEvent,
  WorkspaceConnectionRecord,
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
  workspaceId?: string;
  subjectId?: string;
  axis?: "platform" | "agent";
  fingerprint?: string;
  scopeKey?: string;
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
  actor?: string;
  workspaceId?: string;
  subjectId?: string;
  axis?: "platform" | "agent";
  fingerprint?: string;
  planId?: string;
  reason?: string;
  previousBaselineId?: string;
  /** Optimistic concurrency guard: fail if the active baseline differs. */
  expectedActiveId?: string | null;
  eventAction?: BaselineEvent["action"];
}

export interface PlanExecutionFilter {
  planId?: string;
  workspaceId?: string;
  status?: PlanExecutionRecord["status"];
  idempotencyKey?: string;
  parentExecutionId?: string;
  limit?: number;
}

export interface PlanRecordFilter {
  status?: RegressionPlanRecord["status"];
  includeArchived?: boolean;
  workspaceId?: string;
  limit?: number;
}

export interface GateVerdictFilter {
  planExecutionId?: string;
  baselineRunId?: string;
  candidateRunId?: string;
  verdict?: GateVerdict["verdict"];
  limit?: number;
}

export interface WorkspaceConnectionFilter {
  workspaceId?: string;
  kind?: WorkspaceConnectionRecord["kind"];
  status?: WorkspaceConnectionRecord["status"];
  includeAllStatuses?: boolean;
  limit?: number;
}

export interface EnvironmentLeaseFilter {
  workspaceId?: string;
  executionId?: string;
  leaseId?: string;
  jobId?: string;
  provider?: string;
  phase?: EnvironmentLeaseRecord["phase"];
  cleanupStatus?: EnvironmentLeaseRecord["cleanupStatus"];
  expiredBefore?: string;
  limit?: number;
}

export interface EnvironmentQuarantineFilter {
  workspaceId?: string;
  provider?: string;
  resourceId?: string;
  status?: EnvironmentQuarantineRecord["status"];
  limit?: number;
}

export interface ExternalOperationReceiptFilter {
  workspaceId?: string;
  scopeId?: string;
  service?: string;
  idempotencyKey?: string;
  status?: ExternalOperationReceipt["status"];
  limit?: number;
}

export interface WorkspaceConnectionAuditFilter {
  workspaceId?: string;
  connectionId?: string;
  action?: WorkspaceConnectionAuditEvent["action"];
  limit?: number;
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
import type { StoredWorkspaceConnection } from "../workspace-connections.js";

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
  listAgentProfileRevisions(profileId: string): Promise<StoredAgentProfile[]>;
  saveProfileDraft(record: ProfileDraftRecord): Promise<void>;
  getProfileDraft(profileId: string): Promise<ProfileDraftRecord | undefined>;
  deleteProfileDraft(profileId: string): Promise<boolean>;
  saveProfileLifecycle(record: ProfileLifecycleRecord): Promise<void>;
  getProfileLifecycle(profileId: string): Promise<ProfileLifecycleRecord | undefined>;
  listProfileLifecycles(): Promise<ProfileLifecycleRecord[]>;
  saveProfileDeployment(record: ProfileDeploymentRecord): Promise<void>;
  listProfileDeployments(filter?: ProfileDeploymentFilter): Promise<ProfileDeploymentRecord[]>;
  saveRegressionPlan(record: RegressionPlanRecord): Promise<void>;
  getRegressionPlan(planId: string, revision?: number): Promise<RegressionPlanRecord | undefined>;
  listRegressionPlans(filter?: PlanRecordFilter): Promise<RegressionPlanRecord[]>;
  listRegressionPlanRevisions(planId: string): Promise<RegressionPlanRecord[]>;
  saveEvaluationEnvironment(record: EvaluationEnvironmentRecord): Promise<void>;
  getEvaluationEnvironment(environmentId: string, revision?: number): Promise<EvaluationEnvironmentRecord | undefined>;
  listEvaluationEnvironments(filter?: EvaluationEnvironmentFilter): Promise<EvaluationEnvironmentRecord[]>;
  listEvaluationEnvironmentRevisions(environmentId: string): Promise<EvaluationEnvironmentRecord[]>;
  saveWorkspaceConnection(record: StoredWorkspaceConnection): Promise<void>;
  getWorkspaceConnection(id: string): Promise<StoredWorkspaceConnection | undefined>;
  listWorkspaceConnections(filter?: WorkspaceConnectionFilter): Promise<StoredWorkspaceConnection[]>;
  deleteWorkspaceConnection(id: string): Promise<boolean>;
  saveWorkspaceConnectionAudit(event: WorkspaceConnectionAuditEvent): Promise<void>;
  listWorkspaceConnectionAudits(filter?: WorkspaceConnectionAuditFilter): Promise<WorkspaceConnectionAuditEvent[]>;
  saveEnvironmentLease(record: EnvironmentLeaseRecord): Promise<void>;
  getEnvironmentLease(leaseId: string): Promise<EnvironmentLeaseRecord | undefined>;
  listEnvironmentLeases(filter?: EnvironmentLeaseFilter): Promise<EnvironmentLeaseRecord[]>;
  saveEnvironmentQuarantine(record: EnvironmentQuarantineRecord): Promise<void>;
  getEnvironmentQuarantine(id: string): Promise<EnvironmentQuarantineRecord | undefined>;
  listEnvironmentQuarantines(filter?: EnvironmentQuarantineFilter): Promise<EnvironmentQuarantineRecord[]>;
  saveExternalOperationReceipt(record: ExternalOperationReceipt): Promise<void>;
  listExternalOperationReceipts(filter?: ExternalOperationReceiptFilter): Promise<ExternalOperationReceipt[]>;
  savePlanExecution(record: PlanExecutionRecord): Promise<void>;
  getPlanExecution(id: string): Promise<PlanExecutionRecord | undefined>;
  listPlanExecutions(filter?: PlanExecutionFilter): Promise<PlanExecutionRecord[]>;
  saveGateVerdict(verdict: GateVerdict): Promise<void>;
  getGateVerdict(id: string): Promise<GateVerdict | undefined>;
  listGateVerdicts(filter?: GateVerdictFilter): Promise<GateVerdict[]>;
  listBaselineEvents(scopeKey?: string): Promise<BaselineEvent[]>;
  saveRegressionTriage(record: RegressionTriageRecord): Promise<void>;
  getRegressionTriage(regressionId: string): Promise<RegressionTriageRecord | undefined>;
  updateRegressionTriage(id: string, update: RegressionTriageUpdate): Promise<RegressionRecord | undefined>;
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
