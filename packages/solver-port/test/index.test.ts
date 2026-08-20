import { describe, expect, it } from "vitest";
import { ANALYSIS_KINDS, isAnalysisKind, isSolveRequest } from "../src/index.js";

describe("@gridlab/solver-port", () => {
  it("exports the analysis kind list and guards", () => {
    expect(ANALYSIS_KINDS.length).toBe(8);
    expect(typeof isAnalysisKind).toBe("function");
    expect(typeof isSolveRequest).toBe("function");
  });
});
