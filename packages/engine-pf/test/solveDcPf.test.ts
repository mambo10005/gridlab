import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importMatpower } from "@gridlab/io";
import type { Case } from "@gridlab/schema";
import { solveAcPf, solveDcPf } from "../src/index.js";
import { checkDcDense, denseDcReference } from "../src/parity.js";

/**
 * DC power-flow suite (W1-R5 / AC-5, Node stage; the browser stage re-runs it
 * in S8 on the same fixture directory).
 *
 * Reference definition (WA-15, orchestrator-ratified): the stored VM/VA
 * fixture columns are AC solutions and are NOT valid DC references — a DC
 * solve of the same file legitimately differs from them by whole MW/degrees.
 * The references here are therefore:
 *
 *  1. Hand-built 3-bus and 4-bus cases with exact solutions derived by hand
 *     in the comments — engine matched to 1e-12.
 *  2. An independent dense verification computed IN-TEST from the case file
 *     alone: dense B' + injections built with straight loops (no code shared
 *     with the engine), dense-solved by Gaussian elimination, compared to the
 *     engine at 1e-10 on angles and flows for all five fixtures. Because the
 *     reference is computed rather than stored, DC needs no reference-quality
 *     gate.
 *  3. Conservation: specified non-slack injections plus the slack pickup
 *     implied by the engine's branch flows sum to zero, 1e-8 pu.
 *  4. Plausibility against AC (documented, loose — see that describe block).
 *  5. Structural invalidity throws; a singular B' on these fixtures would be
 *     a bug, so the engine does not swallow SingularMatrixError.
 *
 * Fixture provenance (AC-7): ../fixtures/matpower/*.m are byte-identical
 * copies of the verbatim MATPOWER distribution case files (retrieval table in
 * ../fixtures/matpower/SOURCES.md).
 */

function fixtureText(name: string): string {
  return readFileSync(
    fileURLToPath(new URL(`../fixtures/matpower/${name}.m`, import.meta.url)),
    "utf8",
  );
}

const allFixtures = ["case14", "case30", "case_ieee30", "case57", "case118"] as const;

const DEG = 180 / Math.PI;

// ---------------------------------------------------------------------------
// Case-literal helpers for the hand-built networks
// ---------------------------------------------------------------------------

function emptyCase(): Pick<Case, "schemaVersion" | "shunts" | "storage" | "zones" | "loads" | "generators"> {
  return { schemaVersion: 1, generators: [], loads: [], shunts: [], storage: [], zones: [] };
}

/**
 * Hand case A — 3-bus symmetric mesh, exact rational solution.
 *
 * base 100 MVA; buses b1 (slack), b2, b3; three lines of x = 0.5 pu
 * (susceptance b = 1/x = 2 each): b1-b2, b1-b3, b2-b3. Load 90 MW at b3.
 *
 * Injections (pu): P2 = 0, P3 = -0.9. Reduced system (slack b1 removed):
 *   [ 4 -2] [th2]   [ 0  ]        4*th2 - 2*th3 = 0    => th2 = th3/2
 *   [-2  4] [th3] = [-0.9]        -th3 + 4*th3 = -0.9  => th3 = -0.3, th2 = -0.15
 * Flows: f12 = 2*(0 + 0.15)      = 0.3 pu = 30 MW
 *        f13 = 2*(0 + 0.30)      = 0.6 pu = 60 MW
 *        f23 = 2*(-0.15 + 0.30)  = 0.3 pu = 30 MW
 * Balance at b3: 60 + 30 = 90 MW consumed; slack picks up 90 MW.
 */
function handCaseA(): Case {
  return {
    ...emptyCase(),
    baseMVA: 100,
    buses: [
      { id: "b1", baseKV: 138, type: "slack" },
      { id: "b2", baseKV: 138, type: "pq" },
      { id: "b3", baseKV: 138, type: "pq" },
    ],
    branches: [
      { id: "L12", from: "b1", to: "b2", r: 0.01, x: 0.5, b: 0, status: 1 },
      { id: "L13", from: "b1", to: "b3", r: 0.01, x: 0.5, b: 0, status: 1 },
      { id: "L23", from: "b2", to: "b3", r: 0.01, x: 0.5, b: 0, status: 1 },
    ],
    generators: [
      {
        id: "G1", bus: "b1", pMW: 90, qMVAr: 0, pMinMW: 0, pMaxMW: 200,
        qMinMVAr: -100, qMaxMVAr: 100, vSetpointPu: 1.0, status: 1,
      },
    ],
    loads: [{ id: "D3", bus: "b3", pMW: 90, qMVAr: 20 }],
  };
}

/** Phase shift of hand case B's L3, radians (10 degrees). */
const SHIFT_B = (10 * Math.PI) / 180;

/**
 * Hand case B — 4-bus chain exercising tap, phase shift, an out-of-service
 * branch, a bus shunt, and an out-of-service generator. Radial, so the flows
 * are forced by conservation alone and the angles follow branch by branch.
 *
 * base 100 MVA; chain b1 (slack) -L1- b2 -L2- b3 -L3- b4, plus L4: b1-b4
 * OUT of service (must contribute nothing). Susceptances b = 1/(x*tap):
 *   L1: x = 0.25            -> b = 4
 *   L2: x = 0.4, tap = 1.25 -> b = 1/(0.4*1.25) = 2
 *   L3: x = 0.2, shift 10deg-> b = 5, s = pi/18 rad
 * Injections (pu): gen 30 MW at b2 (+0.3; the status-0 gen at b3 is ignored),
 * shunt gsMW = 20 at b3 (-0.2 fixed withdrawal; bsMVAr ignored in DC), load
 * 50 MW at b4 (-0.5; its qMVAr ignored).
 *
 * Tree flows (from-to along the chain): f_L3 = 0.5 (all of b4's load);
 * f_L2 = 0.2 + 0.5 = 0.7; f_L1 = 0.7 - 0.3 = 0.4; slack pickup 0.4.
 * Angles from f = b*(th_f - th_t - s):
 *   th2 = 0 - 0.4/4          = -0.1
 *   th3 = -0.1 - 0.7/2       = -0.45
 *   th4 = -0.45 - 0.5/5 - s  = -0.55 - pi/18
 */
function handCaseB(): Case {
  return {
    ...emptyCase(),
    baseMVA: 100,
    buses: [
      { id: "b1", baseKV: 138, type: "slack" },
      { id: "b2", baseKV: 138, type: "pv" },
      { id: "b3", baseKV: 138, type: "pq" },
      { id: "b4", baseKV: 138, type: "pq" },
    ],
    branches: [
      { id: "L1", from: "b1", to: "b2", r: 0.01, x: 0.25, b: 0, status: 1 },
      { id: "L2", from: "b2", to: "b3", r: 0.01, x: 0.4, b: 0, tapRatio: 1.25, status: 1 },
      { id: "L3", from: "b3", to: "b4", r: 0.01, x: 0.2, b: 0, phaseShiftDeg: 10, status: 1 },
      { id: "L4", from: "b1", to: "b4", r: 0.01, x: 0.3, b: 0, status: 0 },
    ],
    generators: [
      {
        id: "G2", bus: "b2", pMW: 30, qMVAr: 0, pMinMW: 0, pMaxMW: 100,
        qMinMVAr: -50, qMaxMVAr: 50, vSetpointPu: 1.0, status: 1,
      },
      {
        id: "G3-off", bus: "b3", pMW: 999, qMVAr: 0, pMinMW: 0, pMaxMW: 999,
        qMinMVAr: -50, qMaxMVAr: 50, vSetpointPu: 1.0, status: 0,
      },
    ],
    loads: [{ id: "D4", bus: "b4", pMW: 50, qMVAr: 30 }],
    shunts: [{ id: "S3", bus: "b3", gsMW: 20, bsMVAr: 5 }],
  };
}

// ---------------------------------------------------------------------------
// The independent dense DC reference (straight loops, dense B', Gaussian
// elimination — no code shared with the engine) was extracted VERBATIM to
// ../src/parity.ts in S8, along with the checkDcDense verdict runner, so the
// browser harness (e2e/) runs the exact same verification on the built
// engine bundle. Conservation and plausibility below still consume it here.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 1. Hand-built cases, exact solutions (1e-12)
// ---------------------------------------------------------------------------

describe("solveDcPf — hand-derived exact solutions", () => {
  it("hand case A: 3-bus symmetric mesh", () => {
    const result = solveDcPf(handCaseA());
    const va = new Map(result.busAngles.map((b) => [b.bus, b.vaDeg]));
    const flow = new Map(result.branchFlows.map((b) => [b.branch, b.pMW]));
    expect(Math.abs(va.get("b1")! - 0)).toBeLessThan(1e-12);
    expect(Math.abs(va.get("b2")! - -0.15 * DEG)).toBeLessThan(1e-12);
    expect(Math.abs(va.get("b3")! - -0.3 * DEG)).toBeLessThan(1e-12);
    expect(Math.abs(flow.get("L12")! - 30)).toBeLessThan(1e-12);
    expect(Math.abs(flow.get("L13")! - 60)).toBeLessThan(1e-12);
    expect(Math.abs(flow.get("L23")! - 30)).toBeLessThan(1e-12);
  });

  it("hand case B: tap, phase shift, out-of-service branch and generator, gs shunt", () => {
    const result = solveDcPf(handCaseB());
    const va = new Map(result.busAngles.map((b) => [b.bus, b.vaDeg]));
    const flow = new Map(result.branchFlows.map((b) => [b.branch, b.pMW]));
    expect(Math.abs(va.get("b1")! - 0)).toBeLessThan(1e-12);
    expect(Math.abs(va.get("b2")! - -0.1 * DEG)).toBeLessThan(1e-12);
    expect(Math.abs(va.get("b3")! - -0.45 * DEG)).toBeLessThan(1e-12);
    expect(Math.abs(va.get("b4")! - (-0.55 - SHIFT_B) * DEG)).toBeLessThan(1e-12);
    expect(Math.abs(flow.get("L1")! - 40)).toBeLessThan(1e-12);
    expect(Math.abs(flow.get("L2")! - 70)).toBeLessThan(1e-12);
    expect(Math.abs(flow.get("L3")! - 50)).toBeLessThan(1e-12);
    expect(flow.get("L4")).toBe(0); // out of service carries exactly nothing
  });

  it("result shape: one angle per bus, one flow per branch, case order", () => {
    const c = handCaseB();
    const result = solveDcPf(c);
    expect(result.busAngles.map((b) => b.bus)).toEqual(c.buses.map((b) => b.id));
    expect(result.branchFlows.map((b) => b.branch)).toEqual(c.branches.map((b) => b.id));
  });
});

// ---------------------------------------------------------------------------
// 2. Independent dense verification on all five fixtures (1e-10)
// 3. Conservation including slack pickup (1e-8 pu)
// ---------------------------------------------------------------------------

describe("solveDcPf — dense verification and conservation on IEEE fixtures", () => {
  for (const name of allFixtures) {
    it(`${name}: engine matches the in-test dense solve to 1e-10`, () => {
      const c = importMatpower(fixtureText(name));
      const v = checkDcDense(name, c);
      console.log(
        `dc-dense ${name}: maxAngleErr=${v.maxAngleErrDeg.toExponential(3)} deg` +
          (v.worstAngleBus !== null ? ` (bus ${v.worstAngleBus})` : "") +
          `, maxFlowErr=${v.maxFlowErrMW.toExponential(3)} MW` +
          (v.worstFlowBranch !== null ? ` (branch ${v.worstFlowBranch})` : ""),
      );
      expect(v.maxAngleErrDeg, `${name} max angle error vs dense (deg)`).toBeLessThan(v.tol);
      expect(v.maxFlowErrMW, `${name} max flow error vs dense (MW)`).toBeLessThan(v.tol);
      expect(v.pass).toBe(true);
    });

    it(`${name}: injections including slack pickup sum to zero (1e-8 pu)`, () => {
      const c = importMatpower(fixtureText(name));
      const result = solveDcPf(c);
      const { pSpecPuByBus } = denseDcReference(c);
      const slackId = c.buses.find((b) => b.type === "slack")!.id;

      // Net branch outflow per bus from the engine's own reported flows.
      const outflowPu = new Map<string, number>(c.buses.map((b) => [b.id, 0]));
      const flow = new Map(result.branchFlows.map((b) => [b.branch, b.pMW]));
      for (const br of c.branches) {
        const f = flow.get(br.id)! / c.baseMVA;
        outflowPu.set(br.from, outflowPu.get(br.from)! + f);
        outflowPu.set(br.to, outflowPu.get(br.to)! - f);
      }

      // Every non-slack bus balances its specified injection...
      for (const bus of c.buses) {
        if (bus.id === slackId) continue;
        expect(
          Math.abs(outflowPu.get(bus.id)! - pSpecPuByBus.get(bus.id)!),
          `balance at bus ${bus.id}`,
        ).toBeLessThan(1e-8);
      }
      // ...and the slack pickup closes the system exactly (lossless DC).
      const slackPickupPu = outflowPu.get(slackId)!;
      let total = slackPickupPu;
      for (const bus of c.buses) {
        if (bus.id !== slackId) total += pSpecPuByBus.get(bus.id)!;
      }
      expect(Math.abs(total), "system total incl. slack pickup").toBeLessThan(1e-8);
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Plausibility against the AC solution (documented, loose)
// ---------------------------------------------------------------------------

describe("solveDcPf — plausibility against AC on case14", () => {
  /**
   * Why there is no tight DC-vs-AC band: the DC approximation drops losses
   * (r ignored), reactive power and voltage magnitudes (V = 1 pu everywhere),
   * and linearizes sin(th) = th. On a real network those terms are worth
   * whole MW and degrees, and the gap is case-dependent — any numeric band
   * would be an arbitrary constant tuned to this fixture, asserting nothing.
   * What IS structural: DC must agree with AC on the direction of every
   * meaningfully loaded branch. So the assertion is sign agreement on major
   * flows (|AC from-side flow| > 10 MW), nothing tighter.
   */
  it("agrees with AC on the direction of all major case14 flows", () => {
    const c = importMatpower(fixtureText("case14"));
    const ac = solveAcPf(c);
    expect(ac.converged).toBe(true);
    const dc = solveDcPf(c);
    const dcFlow = new Map(dc.branchFlows.map((b) => [b.branch, b.pMW]));
    let majors = 0;
    for (const acBranch of ac.branchFlows) {
      if (Math.abs(acBranch.pFromMW) <= 10) continue;
      majors++;
      expect(
        Math.sign(dcFlow.get(acBranch.branch)!),
        `direction of branch ${acBranch.branch} (AC ${acBranch.pFromMW.toFixed(1)} MW)`,
      ).toBe(Math.sign(acBranch.pFromMW));
    }
    expect(majors).toBeGreaterThan(5); // the check must actually bite
  });
});

// ---------------------------------------------------------------------------
// 5. Structural invalidity throws
// ---------------------------------------------------------------------------

describe("solveDcPf — structural invalidity", () => {
  it("throws when the case has no slack bus", () => {
    const c = handCaseA();
    c.buses = c.buses.map((b) => (b.type === "slack" ? { ...b, type: "pq" as const } : b));
    expect(() => solveDcPf(c)).toThrow(/slack/);
  });

  it("throws when a branch references an unknown bus", () => {
    const c = handCaseA();
    c.branches = [...c.branches, { id: "Lx", from: "b1", to: "nope", r: 0.01, x: 0.5, b: 0, status: 1 }];
    expect(() => solveDcPf(c)).toThrow(/unknown bus/);
  });

  it("throws on an in-service branch with zero reactance (undefined DC susceptance)", () => {
    const c = handCaseA();
    c.branches = c.branches.map((b) => (b.id === "L23" ? { ...b, x: 0 } : b));
    expect(() => solveDcPf(c)).toThrow(/reactance/);
  });
});
