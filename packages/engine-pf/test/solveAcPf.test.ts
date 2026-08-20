import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importMatpower } from "@gridlab/io";
import type { Case } from "@gridlab/schema";
import { solveAcPf } from "../src/index.js";
import {
  GATE_MVA,
  branchBlocks,
  cAdd,
  cConj,
  cMul,
  cPolar,
  calculatedInjection,
  checkAcParity,
  checkAcSelfConsistency,
} from "../src/parity.js";

/**
 * AC-NR parity suite (W1-R5 / AC-4, Node stage; the browser stage re-runs it
 * in S8 on the same fixture directory).
 *
 * Fixture provenance (AC-7): ../fixtures/matpower/*.m are byte-identical
 * copies of the verbatim MATPOWER distribution case files (retrieval table in
 * ../fixtures/matpower/SOURCES.md). For the CDF-derived cases — case14,
 * case57, case118 — the VM/VA columns of mpc.bus are the solved operating
 * points shipped by MATPOWER with the distribution (upstream lineage: IEEE
 * Common Data Format archive, https://labs.ece.uw.edu/pstca/, which publishes
 * the solved voltages); those stored columns are the published reference this
 * suite compares against under the AMENDED AC-4 (W1-R5, user-ratified
 * 2026-08-19, option C): Q-limit enforcement ON, data-precision bands max
 * |VM| error 2e-3 pu and max |VA| error 0.5 deg (slack-relative — see angle
 * note below). The bands are set by the reference data itself, not the
 * solver: the stored columns keep 3 decimals of VM and 2 of VA and came out
 * of CDF-era solution processes whose own convergence slop is measurable —
 * see the reference-quality gate below. Tighter bands arrive with the W9
 * cross-engine regenerated references contracted in the spec (ADR-002); this
 * suite's band provenance is that contract.
 *
 * Reference-quality gate: before comparison, each stored reference bus is
 * checked against the case's own power-flow equations — dense arithmetic on
 * the file + its stored columns only, no engine output involved (so an
 * engine bug cannot widen the gate). A bus whose stored columns violate the
 * shipped data by more than 5 MVA (P at non-slack buses, Q additionally at
 * PQ buses) is a defective reference point, excluded from column comparison
 * (VM and VA) and printed with its magnitude. Measured defects this catches:
 * case57 bus 46 and neighbors (published solution auto-adjusted tap 14-46,
 * up to 45.8 MVA); case118 bus 30 and neighbors (phantom 129.7 MVAr at a
 * zero-injection bus; the CDF original carries the same fixed taps, so the
 * 1961-era stored point simply does not solve the shipped data there);
 * case_ieee30 bus 3 (8.2 MVA). The gate is capped at ceil(5%) of buses per
 * case — a gate that ate the network would be the false-green it guards
 * against, so exceeding the cap fails the suite.
 *
 * case30 (Alsac & Stott 1974 lineage, not CDF) stores VM = 1, VA = 0 on
 * every bus row — a flat start, not a solution — so BY DESIGN (orchestrator
 * ruling 2026-08-19) it is excluded from column parity and held to
 * convergence + the independent self-consistency check instead; the 30-bus
 * parity seat is taken by case_ieee30, the CDF-derived IEEE 30-bus case with
 * genuine solved columns. Every parity reference is guarded against flat
 * (unsolved) stored columns before being trusted.
 *
 * Angle reference: Case v1 buses carry no angle, so the engine fixes the
 * slack angle at 0. case118 stores its slack (bus 69) at VA = 30 deg, so
 * angles are compared slack-relative — exact, no tolerance cost (a uniform
 * rotation is not part of the operating point).
 */


// Bands (VM_TOL_PU / VA_TOL_DEG), the 5-MVA gate, the dense complex reference
// arithmetic, and the per-case verdict runners were extracted VERBATIM to
// ../src/parity.ts in S8 so the browser harness (e2e/) runs the exact same
// checks on the built engine bundle — one implementation, two runtimes. This
// suite asserts on those shared verdicts.

function fixtureText(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../fixtures/matpower/${name}.m`, import.meta.url)),
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// IEEE parity (AC-4)
// ---------------------------------------------------------------------------

const parityCases = ["case14", "case_ieee30", "case57", "case118"] as const;

describe("solveAcPf — IEEE parity against stored MATPOWER solutions", () => {
  for (const name of parityCases) {
    it(`${name}: converges and matches the stored operating point`, () => {
      const source = fixtureText(name);
      const c = importMatpower(source);
      const v = checkAcParity(name, source, c);

      // Guard: a reference must be a solved point, not a flat start (see header).
      expect(v.flatReference, `${name} stored VM/VA columns are flat — not a usable reference`).toBe(false);
      expect(v.converged).toBe(true);
      // A gate that silently ate the network would be a false green.
      expect(v.gateOverflow, `${name}: gate excluded too many buses (cap ${v.gateCap})`).toBe(false);
      for (const e of v.gateExclusions) {
        console.log(
          `gate ${name}: bus ${e.bus} excluded — stored columns self-mismatch ` +
            `${e.worstMVA.toFixed(1)} MVA > ${GATE_MVA} MVA (reference defect, not solver disagreement)`,
        );
      }
      // Parity evidence for the report — always printed.
      console.log(
        `parity ${name}: maxVmErr=${v.maxVmErrPu.toExponential(3)} pu, ` +
          `maxVaErr=${v.maxVaErrDeg.toExponential(3)} deg, iterations=${v.iterations}, ` +
          `qLimitRounds=${v.qLimitRounds}, ` +
          `qLimitedBuses=[${v.qLimitedBuses.join(", ")}]` +
          (v.gateExclusions.length > 0
            ? `, excluded=[${v.gateExclusions.map((e) => e.bus).join(", ")}]`
            : ""),
      );
      expect(v.maxVmErrPu, `${name} max |VM| error (pu)`).toBeLessThanOrEqual(v.vmTolPu);
      expect(v.maxVaErrDeg, `${name} max |VA| error (deg, slack-relative)`).toBeLessThanOrEqual(v.vaTolDeg);
      expect(v.pass).toBe(true);
    });
  }

  it("case30: converges (designed role: flat stored columns, excluded from column parity — see header)", () => {
    const c = importMatpower(fixtureText("case30"));
    const result = solveAcPf(c);
    console.log(`parity case30: self-consistency role (flat stored columns); iterations=${result.iterations}`);
    expect(result.converged).toBe(true);
    expect(result.iterations).toBeLessThanOrEqual(20);
  });

  for (const name of [...parityCases, "case30"]) {
    it(`${name}: solution is self-consistent (independent dense re-check)`, () => {
      const c = importMatpower(fixtureText(name));
      for (const enforceQLimits of [false, true]) {
        const v = checkAcSelfConsistency(name, c, enforceQLimits);
        expect(v.converged).toBe(true);
        expect(v.violations, `${name} enforceQLimits=${enforceQLimits}: dense P/Q mismatches`).toEqual([]);
        expect(v.pass).toBe(true);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Hand-built 3-bus case with a known exact solution (reverse-engineered:
// voltages chosen first, injections computed from them independently).
// ---------------------------------------------------------------------------

const CHOSEN = {
  vm: { "1": 1.02, "2": 1.01, "3": 0.98 },
  vaDeg: { "1": 0, "2": -2, "3": -5 },
} as const;

function threeBusCase(): Case {
  const base: Case = {
    schemaVersion: 1,
    baseMVA: 100,
    buses: [
      { id: "1", baseKV: 138, type: "slack" },
      { id: "2", baseKV: 138, type: "pv" },
      { id: "3", baseKV: 138, type: "pq" },
    ],
    branches: [
      { id: "b1-2", from: "1", to: "2", r: 0.01, x: 0.05, b: 0.02, status: 1 },
      { id: "b2-3", from: "2", to: "3", r: 0.02, x: 0.1, b: 0.04, status: 1 },
      { id: "b1-3", from: "1", to: "3", r: 0.015, x: 0.08, b: 0.03, tapRatio: 1.05, phaseShiftDeg: 2, status: 1 },
      { id: "b-out", from: "1", to: "2", r: 0.05, x: 0.2, b: 0, status: 0 },
    ],
    generators: [],
    loads: [],
    shunts: [{ id: "sh3", bus: "3", gsMW: 5, bsMVAr: 10 }],
    storage: [],
    zones: [],
  };
  // Injections implied by the chosen voltages, computed densely and
  // independently of the engine.
  const vm = new Map(Object.entries(CHOSEN.vm));
  const va = new Map(Object.entries(CHOSEN.vaDeg));
  const s = calculatedInjection(base, vm, va);
  const s2 = s.get("2")!;
  const s3 = s.get("3")!;
  // Bus 2: PV — a 50/20 load plus a generator making up the implied injection.
  base.loads.push({ id: "load-2", bus: "2", pMW: 50, qMVAr: 20 });
  base.loads.push({ id: "load-3", bus: "3", pMW: -s3.re * 100, qMVAr: -s3.im * 100 });
  base.generators.push(
    { id: "gen-1", bus: "1", pMW: 0, qMVAr: 0, pMinMW: 0, pMaxMW: 500, qMinMVAr: -500, qMaxMVAr: 500, vSetpointPu: 1.02, status: 1 },
    { id: "gen-2", bus: "2", pMW: s2.re * 100 + 50, qMVAr: 0, pMinMW: 0, pMaxMW: 500, qMinMVAr: -500, qMaxMVAr: 500, vSetpointPu: 1.01, status: 1 },
  );
  return base;
}

describe("solveAcPf — hand-built 3-bus case with known solution", () => {
  it("recovers the chosen voltages essentially exactly", () => {
    const c = threeBusCase();
    const result = solveAcPf(c);
    expect(result.converged).toBe(true);
    for (const bus of result.busVoltages) {
      expect(
        Math.abs(bus.vmPu - CHOSEN.vm[bus.bus as keyof typeof CHOSEN.vm]),
        `vm at ${bus.bus}`,
      ).toBeLessThan(1e-7);
      expect(
        Math.abs(bus.vaDeg - CHOSEN.vaDeg[bus.bus as keyof typeof CHOSEN.vaDeg]),
        `va at ${bus.bus}`,
      ).toBeLessThan(1e-5);
    }
  });

  it("reports branch flows matching the independent dense computation, both ends", () => {
    const c = threeBusCase();
    const result = solveAcPf(c);
    const vm = new Map(result.busVoltages.map((b) => [b.bus, b.vmPu]));
    const va = new Map(result.busVoltages.map((b) => [b.bus, b.vaDeg]));
    for (const branch of c.branches) {
      const flow = result.branchFlows.find((f) => f.branch === branch.id)!;
      if (branch.status !== 1) {
        expect(flow).toMatchObject({ pFromMW: 0, qFromMVAr: 0, pToMW: 0, qToMVAr: 0 });
        continue;
      }
      const { yff, yft, ytf, ytt } = branchBlocks(branch);
      const vf = cPolar(vm.get(branch.from)!, (va.get(branch.from)! * Math.PI) / 180);
      const vt = cPolar(vm.get(branch.to)!, (va.get(branch.to)! * Math.PI) / 180);
      const sf = cMul(vf, cConj(cAdd(cMul(yff, vf), cMul(yft, vt))));
      const st = cMul(vt, cConj(cAdd(cMul(ytf, vf), cMul(ytt, vt))));
      expect(Math.abs(flow.pFromMW - sf.re * 100), `${branch.id} pFrom`).toBeLessThan(1e-4);
      expect(Math.abs(flow.qFromMVAr - sf.im * 100), `${branch.id} qFrom`).toBeLessThan(1e-4);
      expect(Math.abs(flow.pToMW - st.re * 100), `${branch.id} pTo`).toBeLessThan(1e-4);
      expect(Math.abs(flow.qToMVAr - st.im * 100), `${branch.id} qTo`).toBeLessThan(1e-4);
    }
  });

  it("reports the slack net injection implied by the chosen voltages", () => {
    const c = threeBusCase();
    const vm = new Map(Object.entries(CHOSEN.vm));
    const va = new Map(Object.entries(CHOSEN.vaDeg));
    const s1 = calculatedInjection(c, vm, va).get("1")!;
    const result = solveAcPf(c);
    expect(result.slack.bus).toBe("1");
    expect(Math.abs(result.slack.pMW - s1.re * 100)).toBeLessThan(1e-4);
    expect(Math.abs(result.slack.qMVAr - s1.im * 100)).toBeLessThan(1e-4);
  });

  it("result payload survives JSON round-trip unchanged (solver-port contract)", () => {
    const result = solveAcPf(threeBusCase());
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});

// ---------------------------------------------------------------------------
// Model-contract edges
// ---------------------------------------------------------------------------

describe("solveAcPf — model contract", () => {
  it("absurd load: reports converged:false, does not throw", () => {
    const c = threeBusCase();
    c.loads.push({ id: "load-absurd", bus: "3", pMW: 100000, qMVAr: 50000 });
    const result = solveAcPf(c);
    expect(result.converged).toBe(false);
    expect(result.iterations).toBeLessThanOrEqual(20);
    expect(result.busVoltages).toHaveLength(3);
  });

  it("honors maxIterations and tolerance params", () => {
    const c = threeBusCase();
    const strangled = solveAcPf(c, { maxIterations: 1 });
    expect(strangled.converged).toBe(false);
    expect(strangled.iterations).toBe(1);
    const loose = solveAcPf(c, { tolerance: 1e-3 });
    expect(loose.converged).toBe(true);
    expect(loose.iterations).toBeLessThan(solveAcPf(c).iterations);
  });

  it("a no-injection network is already solved: 0 iterations", () => {
    const c: Case = {
      schemaVersion: 1,
      baseMVA: 100,
      buses: [
        { id: "1", baseKV: 138, type: "slack" },
        { id: "2", baseKV: 138, type: "pq" },
      ],
      branches: [{ id: "b1", from: "1", to: "2", r: 0.01, x: 0.05, b: 0, status: 1 }],
      generators: [
        { id: "g1", bus: "1", pMW: 0, qMVAr: 0, pMinMW: 0, pMaxMW: 100, qMinMVAr: -100, qMaxMVAr: 100, vSetpointPu: 1, status: 1 },
      ],
      loads: [],
      shunts: [],
      storage: [],
      zones: [],
    };
    const result = solveAcPf(c);
    expect(result.converged).toBe(true);
    expect(result.iterations).toBe(0);
  });

  it("a PV bus with no in-service generator degrades to PQ", () => {
    const c = threeBusCase();
    const gen2 = c.generators.find((g) => g.bus === "2")!;
    gen2.status = 0;
    const result = solveAcPf(c);
    expect(result.converged).toBe(true);
    // No generator holds the setpoint: the bus sags below it under load.
    const bus2 = result.busVoltages.find((b) => b.bus === "2")!;
    expect(bus2.vmPu).toBeLessThan(1.01);
  });

  it("PV setpoint comes from the first in-service generator on the bus", () => {
    const c = threeBusCase();
    const gen2 = c.generators.find((g) => g.bus === "2")!;
    // An out-of-service unit listed first must be skipped...
    c.generators.splice(c.generators.indexOf(gen2), 0, {
      ...gen2,
      id: "gen-2-off",
      pMW: 0,
      vSetpointPu: 1.05,
      status: 0,
    });
    let result = solveAcPf(c);
    expect(result.converged).toBe(true);
    expect(result.busVoltages.find((b) => b.bus === "2")!.vmPu).toBeCloseTo(1.01, 8);
    // ...and with two in-service units disagreeing, the first one wins.
    c.generators.find((g) => g.id === "gen-2-off")!.status = 1;
    result = solveAcPf(c);
    expect(result.converged).toBe(true);
    expect(result.busVoltages.find((b) => b.bus === "2")!.vmPu).toBeCloseTo(1.05, 8);
  });
});

// ---------------------------------------------------------------------------
// Generator Q-limit enforcement (WA-11; W1-R5 amended 2026-08-19)
// ---------------------------------------------------------------------------

/**
 * Slack (VG 1.0) feeding a PV bus (VG 1.05) over one line: holding 1.05
 * against a 1.0 source across x=0.1 demands far more reactive power than the
 * bus generator's qMax — a provable violation when limits are ignored.
 */
function qViolationCase(loadQMVAr: number, qMin: number, qMax: number): Case {
  return {
    schemaVersion: 1,
    baseMVA: 100,
    buses: [
      { id: "1", baseKV: 138, type: "slack" },
      { id: "2", baseKV: 138, type: "pv" },
    ],
    branches: [{ id: "b1", from: "1", to: "2", r: 0.01, x: 0.1, b: 0, status: 1 }],
    generators: [
      { id: "g1", bus: "1", pMW: 0, qMVAr: 0, pMinMW: 0, pMaxMW: 500, qMinMVAr: -500, qMaxMVAr: 500, vSetpointPu: 1.0, status: 1 },
      { id: "g2", bus: "2", pMW: 20, qMVAr: 0, pMinMW: 0, pMaxMW: 500, qMinMVAr: qMin, qMaxMVAr: qMax, vSetpointPu: 1.05, status: 1 },
    ],
    loads: [{ id: "load-2", bus: "2", pMW: 30, qMVAr: loadQMVAr }],
    shunts: [],
    storage: [],
    zones: [],
  };
}

/** Dense net reactive injection at a bus (pu), from the returned voltages. */
function netQInjection(c: Case, result: ReturnType<typeof solveAcPf>, busId: string): number {
  const vm = new Map(result.busVoltages.map((b) => [b.bus, b.vmPu]));
  const va = new Map(result.busVoltages.map((b) => [b.bus, b.vaDeg]));
  return calculatedInjection(c, vm, va).get(busId)!.im;
}

describe("solveAcPf — generator Q-limit enforcement", () => {
  it("baseline (default off): setpoint held even though gen Q exceeds qMax", () => {
    const c = qViolationCase(30, -5, 5);
    const result = solveAcPf(c);
    expect(result.converged).toBe(true);
    expect(result.busVoltages.find((b) => b.bus === "2")!.vmPu).toBeCloseTo(1.05, 10);
    // Net gen Q = net injection + load Q; provably beyond qMax = 5 MVAr.
    const qGenMVAr = netQInjection(c, result, "2") * 100 + 30;
    expect(qGenMVAr).toBeGreaterThan(5);
    expect(result.qLimits).toBeUndefined();
  });

  it("enforced: bus pinned at qMax, voltage sags below setpoint", () => {
    const c = qViolationCase(30, -5, 5);
    const result = solveAcPf(c, { enforceQLimits: true });
    expect(result.converged).toBe(true);
    const bus2 = result.busVoltages.find((b) => b.bus === "2")!;
    expect(bus2.vmPu).toBeLessThan(1.05);
    // Net injection pinned at (qMax - loadQ)/base = (5 - 30)/100.
    expect(netQInjection(c, result, "2")).toBeCloseTo(-0.25, 6);
    expect(result.qLimits).toMatchObject({ settled: true, limitedBuses: ["2"] });
    expect(result.qLimits!.rounds).toBeGreaterThanOrEqual(1);
  });

  it("enforced: qMin side pins symmetrically, voltage rises above setpoint", () => {
    // Holding 1.05 here takes ~52 MVAr of net injection; an 80 MVAr capacitive
    // load over-injects, forcing the generator below qMin = -5.
    const c = qViolationCase(-80, -5, 5);
    const result = solveAcPf(c, { enforceQLimits: true });
    expect(result.converged).toBe(true);
    expect(result.busVoltages.find((b) => b.bus === "2")!.vmPu).toBeGreaterThan(1.05);
    // Net injection pinned at (qMin - loadQ)/base = (-5 + 80)/100.
    expect(netQInjection(c, result, "2")).toBeCloseTo(0.75, 6);
    expect(result.qLimits).toMatchObject({ settled: true, limitedBuses: ["2"] });
  });

  it("enforced with no violation: identical voltages, zero enforcement rounds", () => {
    const c = threeBusCase(); // gen-2 limits are +/-500 MVAr — never binding
    const plain = solveAcPf(c);
    const enforced = solveAcPf(c, { enforceQLimits: true });
    expect(enforced.converged).toBe(true);
    expect(enforced.busVoltages).toEqual(plain.busVoltages);
    expect(enforced.qLimits).toMatchObject({ settled: true, rounds: 0, limitedBuses: [] });
  });
});
