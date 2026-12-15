/** Derivation lineage and withdrawal contracts (EVL-20). All subjects are opaque ids. */
export interface DerivationLineage {
  schemaVersion: "1.0";
  /** Opaque result id (bundle run id, recording id, evidence id, …). */
  resultId: string;
  kind: "bundle" | "recording" | "regrade" | "report" | "capture";
  sourceCaptureId?: string;
  fixtureRevision?: string;
  planDigest?: string;
  regradeOf?: string;
  /** Opaque subject ids this result derives from. */
  dependsOn: string[];
  artifactPaths?: string[];
  createdAt: string;
}

export interface WithdrawalRecord {
  schemaVersion: "1.0";
  subjectId: string;
  reason?: string;
  withdrawnAt: string;
}

export interface EligibilityVerdict {
  eligible: boolean;
  reasons: string[];
  withdrawnDependencies: string[];
}
