import type { SuiteValidationIssue } from "@kasitek/evals-contracts";

export class SuiteValidationError extends Error {
  constructor(
    message: string,
    readonly issues: SuiteValidationIssue[] = [],
  ) {
    super(message);
    this.name = "SuiteValidationError";
  }
}

export class BundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleError";
  }
}
