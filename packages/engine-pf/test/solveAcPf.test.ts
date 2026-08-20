import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importMatpower } from "@gridlab/io";
import type { Case } from "@gridlab/schema";
import { solveAcPf } from "../src/index.js";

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

const VM_TOL_PU = 2e-3;
const VA_TOL_DEG = 0.5;
/** Reference-quality gate threshold (see header), MVA. */
const GATE_MVA = 5;

function fixtureText(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../fixtures/matpower/${name}.m`, import.meta.url)),
    "utf8",
  );
}

/** Stored VM/VA reference columns, straight from the verbatim mpc.bus matrix. */
function storedSolution(source: string): Map<string, { vm: number; va: number }> {
  const open = /mpc\.bus\s*=\s*\[/.exec(source);
  if (open === null) throw new Error("mpc.bus not found");
  const start = open.index + open[0].length;
  const body = source.slice(start, source.indexOf("]", start));
  const out = new Map<string, { vm: number; va: number }>();
  for (const raw of body.split(";")) {
    const tokens = raw.replace(/%[^\n]*/g, "").trim().split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0) continue;
    // Columns per caseformat.m: bus_i(1) ... Vm(8) Va(9), 1-based.
    out.set(tokens[0]!, { vm: Number(tokens[7]), va: Number(tokens[8]) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Independent dense complex reference implementation (test-only). Used to
// cross-check the engine's sparse polar formulation: same MATPOWER branch
// model, entirely different arithmetic path.
// ---------------------------------------------------------------------------

interface Cx {
  re: number;
  im: number;
}
const cx = (re: number, im: number): Cx => ({ re, im });
const cAdd = (a: Cx, b: Cx): Cx => cx(a.re + b.re, a.im + b.im);
const cSub = (a: Cx, b: Cx): Cx => cx(a.re - b.re, a.im - b.im);
const cMul = (a: Cx, b: Cx): Cx => cx(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
const cConj = (a: Cx): Cx => cx(a.re, -a.im);
const cDiv = (a: Cx, b: Cx): Cx => {
  const d = b.re * b.re + b.im * b.im;
  return cx((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d);
};
const cPolar = (mag: number, angRad: number): Cx => cx(mag * Math.cos(angRad), mag * Math.sin(angRad));

/** Per-branch two-port admittance blocks, MATPOWER model (fixed tap + shift). */
function branchBlocks(branch: Case["branches"][number]): { yff: Cx; yft: Cx; ytf: Cx; ytt: Cx } {
  const ys = cDiv(cx(1, 0), cx(branch.r, branch.x));
  const ych = cx(0, branch.b / 2);
  const t = branch.tapRatio ?? 1;
  const shift = ((branch.phaseShiftDeg ?? 0) * Math.PI) / 180;
  const a = cPolar(t, shift);
  const ySum = cAdd(ys, ych);
  return {
    yff: cx(ySum.re / (t * t), ySum.im / (t * t)),
    yft: cDiv(cx(-ys.re, -ys.im), cConj(a)),
    ytf: cDiv(cx(-ys.re, -ys.im), a),
    ytt: ySum,
  };
}

function denseYbus(c: Case): { y: Cx[][]; indexOf: Map<string, number> } {
  const indexOf = new Map(c.buses.map((b, i) => [b.id, i] as const));
  const n = c.buses.length;
  const y: Cx[][] = Array.from({ length: n }, () => Array.from({ length: n }, () => cx(0, 0)));
  for (const branch of c.branches) {
    if (branch.status !== 1) continue;
    const f = indexOf.get(branch.from)!;
    const t = indexOf.get(branch.to)!;
    const { yff, yft, ytf, ytt } = branchBlocks(branch);
    y[f]![f] = cAdd(y[f]![f]!, yff);
    y[f]![t] = cAdd(y[f]![t]!, yft);
    y[t]![f] = cAdd(y[t]![f]!, ytf);
    y[t]![t] = cAdd(y[t]![t]!, ytt);
  }
  for (const shunt of c.shunts) {
    const k = indexOf.get(shunt.bus)!;
    y[k]![k] = cAdd(y[k]![k]!, cx(shunt.gsMW / c.baseMVA, shunt.bsMVAr / c.baseMVA));
  }
  return { y, indexOf };
}

/** Net specified injection per bus, pu: in-service gens minus loads. */
function specifiedInjection(c: Case): Map<string, Cx> {
  const s = new Map<string, Cx>(c.buses.map((b) => [b.id, cx(0, 0)]));
  for (const g of c.generators) {
    if (g.status !== 1) continue;
    s.set(g.bus, cAdd(s.get(g.bus)!, cx(g.pMW / c.baseMVA, g.qMVAr / c.baseMVA)));
  }
  for (const l of c.loads) {
    s.set(l.bus, cSub(s.get(l.bus)!, cx(l.pMW / c.baseMVA, l.qMVAr / c.baseMVA)));
  }
  return s;
}

/** S_i = V_i * conj(sum_j Y_ij V_j), dense complex, pu. */
function calculatedInjection(
  c: Case,
  vmByBus: Map<string, number>,
  vaDegByBus: Map<string, number>,
): Map<string, Cx> {
  const { y, indexOf } = denseYbus(c);
  const v = c.buses.map((b) => cPolar(vmByBus.get(b.id)!, (vaDegByBus.get(b.id)! * Math.PI) / 180));
  const out = new Map<string, Cx>();
  for (const bus of c.buses) {
    const i = indexOf.get(bus.id)!;
    let sum = cx(0, 0);
    for (let j = 0; j < v.length; j++) sum = cAdd(sum, cMul(y[i]![j]!, v[j]!));
    out.set(bus.id, cMul(v[i]!, cConj(sum)));
  }
  return out;
}

/**
 * Engine-independent physics check: at the returned voltages, the network
 * equations must balance the specified injections — P at every non-slack bus,
 * Q at every PQ bus (buses whose |V| the engine held as PV keep Q free; the
 * slack keeps both free). A wrong Y-bus, wrong mismatch, or fudged result
 * cannot pass this, because it is recomputed densely from the Case alone.
 */
function assertSelfConsistent(c: Case, result: ReturnType<typeof solveAcPf>, tolPu: number): void {
  const vm = new Map(result.busVoltages.map((b) => [b.bus, b.vmPu]));
  const va = new Map(result.busVoltages.map((b) => [b.bus, b.vaDeg]));
  const sCalc = calculatedInjection(c, vm, va);
  const sSpec = specifiedInjection(c);
  const pvBuses = new Set(
    c.buses
      .filter((b) => b.type === "pv" && c.generators.some((g) => g.bus === b.id && g.status === 1))
      .map((b) => b.id),
  );
  // Buses pinned at a Q limit inject the limit, not the generators' scheduled
  // Q — their reactive balance is asserted by the enforcement tests instead.
  for (const id of result.qLimits?.limitedBuses ?? []) pvBuses.add(id);
  for (const bus of c.buses) {
    if (bus.type === "slack") continue;
    const dp = Math.abs(sCalc.get(bus.id)!.re - sSpec.get(bus.id)!.re);
    expect(dp, `P mismatch at bus ${bus.id}`).toBeLessThan(tolPu);
    if (!pvBuses.has(bus.id)) {
      const dq = Math.abs(sCalc.get(bus.id)!.im - sSpec.get(bus.id)!.im);
      expect(dq, `Q mismatch at bus ${bus.id}`).toBeLessThan(tolPu);
    }
  }
}

/**
 * Reference-quality gate (see header): buses whose STORED columns violate the
 * case's own equations by more than the threshold, with the worst magnitude.
 * Engine-independent by construction — only the Case and the stored columns
 * enter the computation.
 */
function referenceQualityGate(
  c: Case,
  ref: Map<string, { vm: number; va: number }>,
): Array<{ bus: string; worstMVA: number }> {
  const vm = new Map([...ref].map(([id, r]) => [id, r.vm] as const));
  const va = new Map([...ref].map(([id, r]) => [id, r.va] as const));
  const sCalc = calculatedInjection(c, vm, va);
  const sSpec = specifiedInjection(c);
  const out: Array<{ bus: string; worstMVA: number }> = [];
  for (const bus of c.buses) {
    if (bus.type === "slack") continue; // P and Q both free at the slack
    const dp = Math.abs(sCalc.get(bus.id)!.re - sSpec.get(bus.id)!.re);
    // Q is free wherever generators can absorb it (PV lineage); binding at PQ.
    const dq = bus.type === "pq" ? Math.abs(sCalc.get(bus.id)!.im - sSpec.get(bus.id)!.im) : 0;
    const worstMVA = Math.max(dp, dq) * c.baseMVA;
    if (worstMVA > GATE_MVA) out.push({ bus: bus.id, worstMVA });
  }
  return out;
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
      const reference = storedSolution(source);

      // Guard: a reference must be a solved point, not a flat start (see header).
      const flat = [...reference.values()].every((r) => r.vm === 1 && r.va === 0);
      expect(flat, `${name} stored VM/VA columns are flat — not a usable reference`).toBe(false);

      const result = solveAcPf(c, { enforceQLimits: true });
      expect(result.converged).toBe(true);

      const slackId = c.buses.find((b) => b.type === "slack")!.id;
      const computed = new Map(result.busVoltages.map((b) => [b.bus, b]));
      const slackVaStored = reference.get(slackId)!.va;
      const slackVaComputed = computed.get(slackId)!.vaDeg;

      const gateExclusions = referenceQualityGate(c, reference);
      const excluded = new Set(gateExclusions.map((e) => e.bus));
      // A gate that silently ate the network would be a false green.
      expect(excluded.size, `${name}: gate excluded too many buses`).toBeLessThanOrEqual(
        Math.ceil(0.05 * c.buses.length),
      );
      for (const e of gateExclusions) {
        console.log(
          `gate ${name}: bus ${e.bus} excluded — stored columns self-mismatch ` +
            `${e.worstMVA.toFixed(1)} MVA > ${GATE_MVA} MVA (reference defect, not solver disagreement)`,
        );
      }
      let maxVmErr = 0;
      let maxVaErr = 0;
      for (const bus of c.buses) {
        if (excluded.has(bus.id)) continue;
        const got = computed.get(bus.id)!;
        const want = reference.get(bus.id)!;
        maxVmErr = Math.max(maxVmErr, Math.abs(got.vmPu - want.vm));
        maxVaErr = Math.max(
          maxVaErr,
          Math.abs(got.vaDeg - slackVaComputed - (want.va - slackVaStored)),
        );
      }
      // Parity evidence for the report — always printed.
      console.log(
        `parity ${name}: maxVmErr=${maxVmErr.toExponential(3)} pu, ` +
          `maxVaErr=${maxVaErr.toExponential(3)} deg, iterations=${result.iterations}, ` +
          `qLimitRounds=${result.qLimits!.rounds}, ` +
          `qLimitedBuses=[${result.qLimits!.limitedBuses.join(", ")}]` +
          (excluded.size > 0 ? `, excluded=[${[...excluded].join(", ")}]` : ""),
      );
      expect(maxVmErr, `${name} max |VM| error (pu)`).toBeLessThanOrEqual(VM_TOL_PU);
      expect(maxVaErr, `${name} max |VA| error (deg, slack-relative)`).toBeLessThanOrEqual(VA_TOL_DEG);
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
        const result = solveAcPf(c, { enforceQLimits });
        expect(result.converged).toBe(true);
        assertSelfConsistent(c, result, 1e-6);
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
