import { describe, expect, it } from "vitest";
import type { Case } from "@gridlab/schema";
import type { SolveRequest, SolveResult } from "../src/index.js";

/** Minimal valid two-bus case for envelope round-tripping. */
const caseData: Case = {
  schemaVersion: 1,
  baseMVA: 100,
  buses: [
    { id: "b1", baseKV: 138, type: "slack" },
    { id: "b2", baseKV: 138, type: "pq" },
  ],
  branches: [
    { id: "l1", from: "b1", to: "b2", r: 0.01, x: 0.1, b: 0.02, status: 1 },
  ],
  generators: [
    {
      id: "g1",
      bus: "b1",
      pMW: 50,
      qMVAr: 10,
      pMinMW: 0,
      pMaxMW: 100,
      qMinMVAr: -50,
      qMaxMVAr: 50,
      vSetpointPu: 1.0,
      status: 1,
    },
  ],
  loads: [{ id: "d1", bus: "b2", pMW: 48, qMVAr: 9 }],
  storage: [],
  zones: [],
};

const request: SolveRequest<"pf.ac"> = {
  kind: "pf.ac",
  caseData,
  params: { tolerance: 1e-8, maxIterations: 20, enforceQLimits: true },
  jobId: "job-42",
};

const result: SolveResult<"pf.ac"> = {
  engine: { id: "engine-pf", version: "0.0.0" },
  status: "ok",
  data: {
    converged: true,
    iterations: 4,
    busVoltages: [
      { bus: "b1", vmPu: 1.0, vaDeg: 0 },
      { bus: "b2", vmPu: 0.982, vaDeg: -2.7 },
    ],
    branchFlows: [
      {
        branch: "l1",
        pFromMW: 48.3,
        qFromMVAr: 9.6,
        pToMW: -48.0,
        qToMVAr: -9.0,
      },
    ],
    slack: { bus: "b1", pMW: 48.3, qMVAr: 9.6 },
  },
  diagnostics: { elapsedMs: 12, iterations: 4, messages: [] },
};

const jsonRoundTrip = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

describe("solver-port contract serializability", () => {
  it("a literal pf.ac SolveRequest survives a JSON round-trip deep-equal", () => {
    expect(jsonRoundTrip(request)).toEqual(request);
  });

  it("a literal pf.ac SolveResult survives a JSON round-trip deep-equal", () => {
    expect(jsonRoundTrip(result)).toEqual(result);
  });
});
