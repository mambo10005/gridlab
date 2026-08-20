import { describe, expect, it } from "vitest";
import { ImportError, importMatpower } from "../src/index.js";

describe("@gridlab/io", () => {
  it("exports the importer entry point", () => {
    expect(typeof importMatpower).toBe("function");
  });

  it("exports the named error class", () => {
    expect(new ImportError("BAD_ROW", "x")).toBeInstanceOf(Error);
  });
});
