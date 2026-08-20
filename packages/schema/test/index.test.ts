import { describe, expect, it } from "vitest";
import { packageName } from "../src/index.js";

describe("@gridlab/schema", () => {
  it("exports its package name", () => {
    expect(packageName).toBe("@gridlab/schema");
  });
});
