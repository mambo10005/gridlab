import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, validate } from "../src/index.js";

describe("@gridlab/schema", () => {
  it("exports the schema version stamp", () => {
    expect(SCHEMA_VERSION).toBe(1);
  });

  it("exports the validate function", () => {
    expect(typeof validate).toBe("function");
  });
});
