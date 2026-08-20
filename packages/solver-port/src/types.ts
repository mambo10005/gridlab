/**
 * Solver-port contract (W1-S7) — the type seam both compute lanes implement.
 *
 * Everything crossing this boundary is FULLY SERIALIZABLE: plain data only —
 * no functions, no class instances, no Dates, no Maps/Sets, no typed arrays.
 * A request or result must survive structuredClone / postMessage / HTTP JSON
 * unchanged (`JSON.parse(JSON.stringify(x))` deep-equals `x`).
 *
 * Concrete payloads exist for the W1 analyses (pf.ac, pf.dc). Every other
 * kind maps to a placeholder type that its owning wave replaces.
 */

import type { Case } from "@gridlab/schema";

/** Every analysis the platform knows about; adapters advertise a subset. */
export const ANALYSIS_KINDS = [
  "pf.ac",
  "pf.dc",
  "opf.dc",
  "n1",
  "market.nodal",
  "market.zonal",
  "market.multiperiod",
  "market.agents",
] as const;

export type AnalysisKind = (typeof ANALYSIS_KINDS)[number];

// ---------------------------------------------------------------------------
// Per-kind parameter payloads
// ---------------------------------------------------------------------------

/** Newton-Raphson AC power flow tuning. */
export interface PfAcParams {
  /** Convergence tolerance on power mismatch, per-unit. Engine default applies when absent. */
  tolerance?: number;
  /** Iteration cap before the engine reports non-convergence. Engine default applies when absent. */
  maxIterations?: number;
  /**
   * Generator Q-limit enforcement: outer-loop PV->PQ switching, the violated
   * bus pinned at its aggregate limit (W1-R5 amended 2026-08-19). Default
   * false — plain NR with PV buses held at setpoint regardless of Q.
   */
  enforceQLimits?: boolean;
}

/** DC power flow takes no tunable parameters in W1 (deliberate — not a placeholder). */
export type PfDcParams = Record<string, never>;

// TODO(W2): placeholder — the DC-OPF wave replaces this type.
export type OpfDcParams = Record<string, never>;
// TODO(W2): placeholder — the N-1 wave replaces this type.
export type N1Params = Record<string, never>;
// TODO(W5+): placeholder — the market waves replace these types.
export type MarketNodalParams = Record<string, never>;
export type MarketZonalParams = Record<string, never>;
export type MarketMultiperiodParams = Record<string, never>;
export type MarketAgentsParams = Record<string, never>;

export interface ParamsMap {
  "pf.ac": PfAcParams;
  "pf.dc": PfDcParams;
  "opf.dc": OpfDcParams;
  n1: N1Params;
  "market.nodal": MarketNodalParams;
  "market.zonal": MarketZonalParams;
  "market.multiperiod": MarketMultiperiodParams;
  "market.agents": MarketAgentsParams;
}

// ---------------------------------------------------------------------------
// Per-kind result payloads
// ---------------------------------------------------------------------------

/** Solved AC operating point for one bus. */
export interface AcBusVoltage {
  /** Bus id from the solved Case. */
  bus: string;
  /** Voltage magnitude, per-unit. */
  vmPu: number;
  /** Voltage angle, degrees. */
  vaDeg: number;
}

/** AC power flow on one branch, measured at both terminals (they differ by losses). */
export interface AcBranchFlow {
  /** Branch id from the solved Case. */
  branch: string;
  /** Active power entering the from-terminal, MW. */
  pFromMW: number;
  /** Reactive power entering the from-terminal, MVAr. */
  qFromMVAr: number;
  /** Active power entering the to-terminal, MW. */
  pToMW: number;
  /** Reactive power entering the to-terminal, MVAr. */
  qToMVAr: number;
}

export interface PfAcResult {
  converged: boolean;
  /** Newton-Raphson iterations performed. */
  iterations: number;
  busVoltages: AcBusVoltage[];
  branchFlows: AcBranchFlow[];
  /** Net injection the slack bus supplies to balance the system. */
  slack: {
    /** Slack bus id. */
    bus: string;
    pMW: number;
    qMVAr: number;
  };
}

/** DC power flow angle at one bus. */
export interface DcBusAngle {
  bus: string;
  /** Voltage angle, degrees. */
  vaDeg: number;
}

/** DC branch flow — lossless, so one signed value (from-to positive). */
export interface DcBranchFlow {
  branch: string;
  pMW: number;
}

export interface PfDcResult {
  busAngles: DcBusAngle[];
  branchFlows: DcBranchFlow[];
}

// TODO(W2): placeholder — the DC-OPF wave replaces this type.
export type OpfDcResult = Record<string, never>;
// TODO(W2): placeholder — the N-1 wave replaces this type.
export type N1Result = Record<string, never>;
// TODO(W5+): placeholder — the market waves replace these types.
export type MarketNodalResult = Record<string, never>;
export type MarketZonalResult = Record<string, never>;
export type MarketMultiperiodResult = Record<string, never>;
export type MarketAgentsResult = Record<string, never>;

export interface ResultMap {
  "pf.ac": PfAcResult;
  "pf.dc": PfDcResult;
  "opf.dc": OpfDcResult;
  n1: N1Result;
  "market.nodal": MarketNodalResult;
  "market.zonal": MarketZonalResult;
  "market.multiperiod": MarketMultiperiodResult;
  "market.agents": MarketAgentsResult;
}

// Compile-time completeness gates: both maps must cover every AnalysisKind
// (tsc fails here if a kind is added without payload types).
type AssertCoversAllKinds<T extends Record<AnalysisKind, unknown>> = T;
type _ParamsMapComplete = AssertCoversAllKinds<ParamsMap>;
type _ResultMapComplete = AssertCoversAllKinds<ResultMap>;

// ---------------------------------------------------------------------------
// Request / result envelopes
// ---------------------------------------------------------------------------

/**
 * A solve request — fully serializable (see module doc): plain data only,
 * no functions or class instances, safe for postMessage and HTTP transport.
 */
export interface SolveRequest<K extends AnalysisKind = AnalysisKind> {
  kind: K;
  caseData: Case;
  params: ParamsMap[K];
  /** Caller-chosen correlation id; cancel(jobId) targets it. */
  jobId: string;
}

/** Provenance: which engine produced a result ("result carries engine id + version"). */
export interface EngineInfo {
  id: string;
  version: string;
}

export type SolveStatus = "ok" | "error" | "cancelled";

export interface SolveDiagnostics {
  elapsedMs?: number;
  iterations?: number;
  /** Human-readable notes: warnings, error detail, convergence commentary. */
  messages: string[];
}

/** A solve result — same serializability contract as SolveRequest. */
export interface SolveResult<K extends AnalysisKind = AnalysisKind> {
  engine: EngineInfo;
  status: SolveStatus;
  /** Present when status is "ok"; absent on "error"/"cancelled". */
  data?: ResultMap[K];
  diagnostics: SolveDiagnostics;
}

// ---------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------

/** The port both compute lanes implement (W2: Worker adapter; later wave: HTTP adapter). */
export interface SolverAdapter {
  /** Kinds this adapter can solve — what the adapter advertises is what the UI offers. */
  capabilities(): AnalysisKind[];
  solve<K extends AnalysisKind>(req: SolveRequest<K>): Promise<SolveResult<K>>;
  /** Best-effort cancellation of an in-flight job by its request jobId. */
  cancel(jobId: string): void;
}
