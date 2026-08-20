import { describe, expect, it } from "vitest";
import {
  ANALYSIS_KINDS,
  isAnalysisKind,
  isSolveRequest,
} from "../src/index.js";

describe("ANALYSIS_KINDS", () => {
  it("lists all eight analysis kinds exactly once", () => {
    expect([...ANALYSIS_KINDS].sort()).toEqual(
      [
        "pf.ac",
        "pf.dc",
        "opf.dc",
        "n1",
        "market.nodal",
        "market.zonal",
        "market.multiperiod",
        "market.agents",
      ].sort(),
    );
    expect(new Set(ANALYSIS_KINDS).size).toBe(ANALYSIS_KINDS.length);
  });
});

describe("isAnalysisKind", () => {
  it("accepts every listed kind", () => {
    for (const kind of ANALYSIS_KINDS) {
      expect(isAnalysisKind(kind)).toBe(true);
    }
  });

  it("rejects non-kinds", () => {
    for (const bad of ["pf", "pf.AC", "", 42, null, undefined, {}, ["pf.ac"]]) {
      expect(isAnalysisKind(bad)).toBe(false);
    }
  });
});

describe("isSolveRequest", () => {
  const valid = {
    kind: "pf.ac",
    caseData: { schemaVersion: 1, baseMVA: 100 },
    params: {},
    jobId: "job-1",
  };

  it("accepts a structurally valid request", () => {
    expect(isSolveRequest(valid)).toBe(true);
  });

  it("rejects missing or mistyped fields", () => {
    expect(isSolveRequest(null)).toBe(false);
    expect(isSolveRequest(undefined)).toBe(false);
    expect(isSolveRequest("pf.ac")).toBe(false);
    expect(isSolveRequest({ ...valid, kind: "nope" })).toBe(false);
    expect(isSolveRequest({ ...valid, jobId: 7 })).toBe(false);
    expect(isSolveRequest({ ...valid, caseData: null })).toBe(false);
    expect(isSolveRequest({ ...valid, params: null })).toBe(false);
    const { params, ...noParams } = valid;
    expect(isSolveRequest(noParams)).toBe(false);
  });
});
