/** Runtime type guards for values arriving over a transport boundary. */

import { ANALYSIS_KINDS, type AnalysisKind, type SolveRequest } from "./types.js";

export function isAnalysisKind(value: unknown): value is AnalysisKind {
  return (
    typeof value === "string" &&
    (ANALYSIS_KINDS as readonly string[]).includes(value)
  );
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Structural guard for SolveRequest. Checks the envelope shape only — it does
 * NOT validate caseData against the schema (use @gridlab/schema validate) or
 * params against the kind's payload type.
 */
export function isSolveRequest(value: unknown): value is SolveRequest {
  if (!isPlainObject(value)) return false;
  return (
    isAnalysisKind(value.kind) &&
    isPlainObject(value.caseData) &&
    isPlainObject(value.params) &&
    typeof value.jobId === "string"
  );
}
