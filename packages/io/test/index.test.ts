import { describe, expect, it } from "vitest";
import { packageName } from "../src/index.js";

describe("@gridlab/io", () => {
  it("exports its package name", () => {
    expect(packageName).toBe("@gridlab/io");
  });
});
