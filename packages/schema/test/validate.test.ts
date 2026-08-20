import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validate, type Case, type ErrorCode } from "../src/index.js";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const loadCase = (name: string): Case =>
  JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), "utf8")) as Case;

describe("validate — valid case", () => {
  it("accepts the small valid case", () => {
    expect(validate(loadCase("valid-small"))).toEqual({ ok: true });
  });
});

describe("validate — malformed fixtures reject with named errors", () => {
  const table: Array<{ fixture: string; code: ErrorCode }> = [
    { fixture: "no-slack", code: "NO_SLACK" },
    { fixture: "multiple-slack", code: "MULTIPLE_SLACK" },
    { fixture: "disconnected-bus", code: "DISCONNECTED_BUS" },
    { fixture: "dangling-ref", code: "DANGLING_REF" },
    { fixture: "duplicate-id", code: "DUPLICATE_ID" },
    { fixture: "bad-per-unit", code: "BAD_PER_UNIT" },
  ];

  for (const { fixture, code } of table) {
    it(`${fixture} -> ${code}`, () => {
      const result = validate(loadCase(fixture));
      expect(result.ok).toBe(false);
      if (result.ok) return; // narrow
      expect(result.errors.map((e) => e.code)).toContain(code);
      for (const err of result.errors) {
        expect(err.message).toBeTruthy();
      }
    });
  }
});

describe("validate — specific error content", () => {
  it("reports every unreachable bus by id", () => {
    const result = validate(loadCase("disconnected-bus"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const disconnected = result.errors.filter((e) => e.code === "DISCONNECTED_BUS");
    expect(disconnected).toHaveLength(1);
    expect(disconnected[0]!.message).toContain("b3");
  });

  it("reports each dangling reference (branch endpoint, load bus, bus zone)", () => {
    const result = validate(loadCase("dangling-ref"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const dangling = result.errors.filter((e) => e.code === "DANGLING_REF");
    expect(dangling.length).toBeGreaterThanOrEqual(3);
    const text = dangling.map((e) => e.message).join(" ");
    expect(text).toContain("b99");
    expect(text).toContain("b98");
    expect(text).toContain("z9");
  });

  it("reports bad per-unit bases for both baseMVA and baseKV", () => {
    const result = validate(loadCase("bad-per-unit"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const bad = result.errors.filter((e) => e.code === "BAD_PER_UNIT");
    expect(bad.length).toBeGreaterThanOrEqual(2);
  });

  it("collects multiple error kinds rather than stopping at the first", () => {
    const noSlack = loadCase("no-slack");
    noSlack.baseMVA = -1;
    const result = validate(noSlack);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const codes = result.errors.map((e) => e.code);
    expect(codes).toContain("NO_SLACK");
    expect(codes).toContain("BAD_PER_UNIT");
  });
});

describe("validate — shunts (WA-10)", () => {
  it("valid fixture carries a shunt and still validates", () => {
    const c = loadCase("valid-small");
    expect(c.shunts.length).toBeGreaterThanOrEqual(1);
    expect(validate(c)).toEqual({ ok: true });
  });

  it("shunt referencing a missing bus -> DANGLING_REF", () => {
    const c = loadCase("valid-small");
    c.shunts.push({ id: "sh-bad", bus: "b99", gsMW: 0, bsMVAr: 5 });
    const result = validate(c);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const dangling = result.errors.filter((e) => e.code === "DANGLING_REF");
    expect(dangling.map((e) => e.message).join(" ")).toContain("b99");
  });

  it("duplicate shunt id -> DUPLICATE_ID", () => {
    const c = loadCase("valid-small");
    const first = c.shunts[0]!;
    c.shunts.push({ ...first });
    const result = validate(c);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.code)).toContain("DUPLICATE_ID");
  });
});
