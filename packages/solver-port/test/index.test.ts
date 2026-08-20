import { describe, expect, it } from "vitest";
import { packageName } from "../src/index.js";

describe("@gridlab/solver-port", () => {
  it("exports its package name", () => {
    expect(packageName).toBe("@gridlab/solver-port");
  });
});
