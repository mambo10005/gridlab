import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validate } from "@gridlab/schema";
import type { Case } from "@gridlab/schema";
import { DEFAULT_BASE_KV, ImportError, importMatpower } from "../src/index.js";

function fixture(relative: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${relative}`, import.meta.url)), "utf8");
}

const ieeeCases = ["case14", "case30", "case57", "case118", "case_ieee30"] as const;

/**
 * Expected counts transcribed from the verbatim distribution files
 * (test/fixtures/matpower/SOURCES.md). loads = buses with nonzero PD or QD.
 */
const expectedCounts: Record<(typeof ieeeCases)[number], { buses: number; branches: number; gens: number; loads: number }> = {
  case14: { buses: 14, branches: 20, gens: 5, loads: 11 },
  case30: { buses: 30, branches: 41, gens: 6, loads: 20 },
  case57: { buses: 57, branches: 80, gens: 7, loads: 42 },
  case118: { buses: 118, branches: 186, gens: 54, loads: 99 },
  case_ieee30: { buses: 30, branches: 41, gens: 6, loads: 21 },
};

function importCase(name: (typeof ieeeCases)[number]): Case {
  return importMatpower(fixture(`matpower/${name}.m`));
}

describe("importMatpower — IEEE distribution files", () => {
  for (const name of ieeeCases) {
    it(`AC-2 accept-side: schema validate() returns ok:true for imported ${name}`, () => {
      expect(validate(importCase(name))).toEqual({ ok: true });
    });

    it(`${name}: bus/branch/gen/load counts match the source file`, () => {
      const c = importCase(name);
      const expected = expectedCounts[name];
      expect(c.buses.length).toBe(expected.buses);
      expect(c.branches.length).toBe(expected.branches);
      expect(c.generators.length).toBe(expected.gens);
      expect(c.loads.length).toBe(expected.loads);
      expect(c.storage).toEqual([]);
    });
  }

  it("case14: header + spot values transcribed from the raw file", () => {
    const c = importCase("case14");
    expect(c.schemaVersion).toBe(1);
    expect(c.baseMVA).toBe(100);

    // bus 1: "1 3 0 0 0 0 1 1.06 0 0 1 1.06 0.94" — type 3 = slack,
    // BASE_KV 0 (unknown in CDF-derived files) -> documented default.
    const bus1 = c.buses.find((b) => b.id === "1");
    expect(bus1?.type).toBe("slack");
    expect(bus1?.baseKV).toBe(DEFAULT_BASE_KV);
    expect(bus1?.zone).toBe("1");
    expect(c.buses.find((b) => b.id === "2")?.type).toBe("pv");
    expect(c.buses.find((b) => b.id === "4")?.type).toBe("pq");
    expect(c.zones).toEqual([{ id: "1", name: "Zone 1" }]);

    // branch row 3: "2 3 0.04699 0.19797 0.0438 0 0 0 0 0 1" — no rating, no tap.
    const b3 = c.branches[2];
    expect(b3).toMatchObject({ from: "2", to: "3", r: 0.04699, x: 0.19797, b: 0.0438, status: 1 });
    expect(b3?.ratingMVA).toBeUndefined();
    expect(b3?.tapRatio).toBeUndefined();
    expect(b3?.phaseShiftDeg).toBeUndefined();

    // branch row 8: "4 7 0 0.20912 0 0 0 0 0.978 0 1" — transformer, ratio 0.978.
    const b8 = c.branches[7];
    expect(b8).toMatchObject({ from: "4", to: "7", r: 0, x: 0.20912, tapRatio: 0.978 });

    // gen row 2: "2 40 42.4 50 -40 1.045 100 1 140 0 ...".
    const g2 = c.generators[1];
    expect(g2).toMatchObject({
      bus: "2",
      pMW: 40,
      qMVAr: 42.4,
      qMaxMVAr: 50,
      qMinMVAr: -40,
      vSetpointPu: 1.045,
      status: 1,
      pMaxMW: 140,
      pMinMW: 0,
    });

    // bus 2: PD 21.7, QD 12.7 -> load on bus 2; bus 1 PD/QD 0 -> no load.
    expect(c.loads.find((l) => l.bus === "2")).toMatchObject({ id: "load-2", pMW: 21.7, qMVAr: 12.7 });
    expect(c.loads.find((l) => l.bus === "1")).toBeUndefined();
  });

  it("case30: real baseKV survives and RATE_A > 0 maps to ratingMVA", () => {
    const c = importCase("case30");
    // bus 1: "1 3 0 0 0 0 1 1 0 135 1 1.05 0.95".
    expect(c.buses.find((b) => b.id === "1")).toMatchObject({ type: "slack", baseKV: 135 });
    // branch row 1: "1 2 0.02 0.06 0.03 130 130 130 0 0 1".
    expect(c.branches[0]).toMatchObject({ from: "1", to: "2", r: 0.02, x: 0.06, b: 0.03, ratingMVA: 130 });
  });

  it("case57: slack bus carries a load; transformer branch tap transcribed", () => {
    const c = importCase("case57");
    // bus 1: "1 3 55 17 0 0 1 1.04 0 0 1 1.06 0.94" — slack WITH load.
    expect(c.buses.find((b) => b.id === "1")?.type).toBe("slack");
    expect(c.loads.find((l) => l.bus === "1")).toMatchObject({ id: "load-1", pMW: 55, qMVAr: 17 });
    // branch row 19: "4 18 0 0.555 0 0 0 0 0.97 0 1".
    expect(c.branches[18]).toMatchObject({ from: "4", to: "18", x: 0.555, tapRatio: 0.97 });
  });

  it("case118: spot values transcribed from the raw file", () => {
    const c = importCase("case118");
    // bus 1: "1 2 51 27 0 0 1 0.955 10.67 138 1 1.06 0.94" — PV with load.
    expect(c.buses.find((b) => b.id === "1")).toMatchObject({ type: "pv", baseKV: 138 });
    expect(c.loads.find((l) => l.bus === "1")).toMatchObject({ pMW: 51, qMVAr: 27 });
    // bus 69: "69 3 0 0 0 0 1 1.035 30 138 1 1.06 0.94" — the slack.
    expect(c.buses.find((b) => b.id === "69")?.type).toBe("slack");
    // gen row 1: "1 0 0 15 -5 0.955 100 1 100 0 ...".
    expect(c.generators[0]).toMatchObject({ bus: "1", qMaxMVAr: 15, qMinMVAr: -5, vSetpointPu: 0.955 });
  });
});

describe("importMatpower — mapping paths absent from the IEEE files", () => {
  // None of the four distribution files carries a phase shifter or an
  // out-of-service element, so those columns are exercised synthetically.
  const synthetic = `
function mpc = synthetic
mpc.version = '2';
mpc.baseMVA = 50;
mpc.bus = [
	1	3	0	0	0	0	1	1.0	0	230	7	1.06	0.94;
	2	1	10	0	0	0	1	1.0	0	230	8	1.06	0.94;
];
mpc.gen = [
	1	20	5	30	-30	1.02	100	1	80	0	0	0	0	0	0	0	0	0	0	0	0;
	1	0	0	10	-10	1.00	100	0	40	0	0	0	0	0	0	0	0	0	0	0	0;
];
mpc.branch = [
	1	2	0.01	0.05	0.002	40	0	0	1.05	-2.5	1	-360	360;
	1	2	0.02	0.06	0	0	0	0	0	0	0	-360	360;
];
`;

  it("imports phase shift, tap, out-of-service gen and branch, and multiple zones", () => {
    const c = importMatpower(synthetic);
    expect(c.baseMVA).toBe(50);
    expect(c.branches[0]).toMatchObject({ tapRatio: 1.05, phaseShiftDeg: -2.5, ratingMVA: 40, status: 1 });
    expect(c.branches[1]?.status).toBe(0);
    expect(c.branches[1]?.tapRatio).toBeUndefined();
    expect(c.generators.map((g) => g.status)).toEqual([1, 0]);
    expect(c.zones.map((z) => z.id).sort()).toEqual(["7", "8"]);
    expect(c.buses.find((b) => b.id === "2")?.zone).toBe("8");
    expect(validate(c)).toEqual({ ok: true });
  });
});

describe("importMatpower — malformed input produces named errors, never a crash", () => {
  function importErrorFor(source: string): ImportError {
    try {
      importMatpower(source);
    } catch (err) {
      expect(err).toBeInstanceOf(ImportError);
      return err as ImportError;
    }
    throw new Error("expected importMatpower to throw ImportError");
  }

  it("truncated file (matrix never closed) -> UNTERMINATED_MATRIX", () => {
    const err = importErrorFor(fixture("malformed/truncated.m"));
    expect(err.code).toBe("UNTERMINATED_MATRIX");
    expect(err.name).toBe("ImportError");
  });

  it("missing mpc.bus -> MISSING_SECTION", () => {
    const err = importErrorFor(fixture("malformed/missing-bus.m"));
    expect(err.code).toBe("MISSING_SECTION");
    expect(err.message).toContain("bus");
  });

  it("non-numeric row entry -> BAD_NUMBER", () => {
    const err = importErrorFor(fixture("malformed/bad-number.m"));
    expect(err.code).toBe("BAD_NUMBER");
  });

  it("missing baseMVA -> MISSING_BASE_MVA", () => {
    const err = importErrorFor("function mpc = x\nmpc.bus = [\n1 3 0 0 0 0 1 1 0 230 1 1.06 0.94;\n];\nmpc.gen = [\n1 0 0 1 -1 1 100 1 1 0 0 0 0 0 0 0 0 0 0 0 0;\n];\nmpc.branch = [\n];\n");
    expect(err.code).toBe("MISSING_BASE_MVA");
  });

  it("row with too few columns -> BAD_ROW", () => {
    const err = importErrorFor("function mpc = x\nmpc.baseMVA = 100;\nmpc.bus = [\n1 3 0 0;\n];\nmpc.gen = [\n];\nmpc.branch = [\n];\n");
    expect(err.code).toBe("BAD_ROW");
  });

  it("unknown bus type -> BAD_BUS_TYPE", () => {
    const err = importErrorFor("function mpc = x\nmpc.baseMVA = 100;\nmpc.bus = [\n1 4 0 0 0 0 1 1 0 230 1 1.06 0.94;\n];\nmpc.gen = [\n];\nmpc.branch = [\n];\n");
    expect(err.code).toBe("BAD_BUS_TYPE");
  });
});

describe("importMatpower — bus shunts (WA-10)", () => {
  /**
   * Expected shunt buses transcribed from the verbatim files: every mpc.bus
   * row with nonzero GS (col 5) or BS (col 6). Verified against the raw
   * files with awk over the bus matrix.
   */
  const expectedShuntBuses: Record<(typeof ieeeCases)[number], string[]> = {
    case14: ["9"],
    case30: ["5", "24"],
    case57: ["18", "25", "53"],
    case118: ["5", "34", "37", "44", "45", "46", "48", "74", "79", "82", "83", "105", "107", "110"],
    case_ieee30: ["10", "24"],
  };

  for (const name of ieeeCases) {
    it(`${name}: shunt buses match the nonzero GS/BS rows of the source`, () => {
      const c = importCase(name);
      expect(c.shunts.map((s) => s.bus)).toEqual(expectedShuntBuses[name]);
      for (const s of c.shunts) {
        expect(s.id).toBe(`shunt-${s.bus}`);
      }
    });
  }

  it("case14: bus 9 shunt values transcribed — GS 0, BS 19", () => {
    // bus 9: "9 1 29.5 16.6 0 19 1 1.056 -14.94 0 1 1.06 0.94".
    expect(importCase("case14").shunts).toEqual([{ id: "shunt-9", bus: "9", gsMW: 0, bsMVAr: 19 }]);
  });

  it("case118: bus 5 reactor imports with negative bsMVAr", () => {
    // bus 5: "5 1 0 0 0 -40 1 1.002 10.96 138 1 1.06 0.94".
    const sh = importCase("case118").shunts.find((s) => s.bus === "5");
    expect(sh).toEqual({ id: "shunt-5", bus: "5", gsMW: 0, bsMVAr: -40 });
  });
});
