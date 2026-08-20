import { CSRMatrix, luFactorize, type Triplet } from "@gridlab/numerics";
import type { Case } from "@gridlab/schema";
import type { PfDcResult } from "@gridlab/solver-port";

/**
 * DC power flow (W1-R5 / AC-5) — the standard linear approximation.
 *
 * Model contract:
 * - B' from in-service branches: series susceptance 1/x scaled by 1/tapRatio
 *   (the linearization of the MATPOWER branch model solveAcPf uses; the
 *   line-charging b and series r play no part in DC). Fixed phase shifters
 *   contribute the standard equivalent injections: flow is
 *   b*(th_f - th_t - shift_rad), so the constant b*shift_rad moves to the
 *   RHS as +b*s at the from bus and -b*s at the to bus.
 * - Specified injections: in-service generators minus loads, pu on baseMVA,
 *   MINUS bus-shunt gsMW/baseMVA. gsMW is defined as active power consumed
 *   at V = 1.0 pu — exactly the voltage DC assumes — so the fixed withdrawal
 *   is trivially consistent with the AC engine's Y-bus conductance treatment
 *   (which consumes vm^2 * gs * base; vm = 1 here). bsMVAr is reactive and
 *   does not exist in DC. This matches MATPOWER's dcpf (Pbus includes
 *   -GS/baseMVA).
 * - Single slack, angle fixed at 0 — the same angle reference solveAcPf
 *   chooses, since Case v1 carries no bus angles. B'th = P is solved on the
 *   slack-reduced system via @gridlab/numerics sparse LU; the slack absorbs
 *   the (lossless) imbalance implicitly.
 * - Branch flow pMW = (th_f - th_t - shift_rad) / (x * tapRatio) * baseMVA,
 *   signed from->to. Out-of-service branches carry exactly 0 and contribute
 *   nothing to B'.
 *
 * Structural invalidity (no slack bus, dangling bus reference, an in-service
 * branch with x = 0 whose DC susceptance is undefined) is a programming
 * error here — callers are expected to have passed schema validation — and
 * throws a plain Error. A singular reduced B' means an electrically
 * disconnected in-service island, which is likewise structural: the
 * SingularMatrixError from the LU propagates untouched (WA-15: for valid
 * cases singularity would be an engine bug, never a condition to swallow).
 */
export function solveDcPf(caseData: Case): PfDcResult {
  const n = caseData.buses.length;
  const base = caseData.baseMVA;
  const indexOf = new Map<string, number>(caseData.buses.map((b, i) => [b.id, i] as const));
  const busIndex = (id: string, kind: string): number => {
    const i = indexOf.get(id);
    if (i === undefined) throw new Error(`${kind} references unknown bus "${id}" — validate the case first`);
    return i;
  };

  const slackIdx = caseData.buses.findIndex((b) => b.type === "slack");
  if (slackIdx === -1) throw new Error("case has no slack bus — validate the case first");

  // --- Specified injections (pu): gens - loads - gs shunts ----------------
  const p = new Float64Array(n);
  for (const gen of caseData.generators) {
    if (gen.status !== 1) continue;
    p[busIndex(gen.bus, `generator "${gen.id}"`)] += gen.pMW / base;
  }
  for (const load of caseData.loads) {
    p[busIndex(load.bus, `load "${load.id}"`)] -= load.pMW / base;
  }
  for (const shunt of caseData.shunts) {
    p[busIndex(shunt.bus, `shunt "${shunt.id}"`)] -= shunt.gsMW / base;
  }

  // --- B' and phase-shift equivalent injections, slack-reduced ------------
  /** Bus index -> row/col in the reduced system; slack maps to -1. */
  const reducedPos = new Int32Array(n).fill(-1);
  let m = 0;
  for (let i = 0; i < n; i++) {
    if (i !== slackIdx) reducedPos[i] = m++;
  }

  /** Per in-service branch: endpoints, susceptance, shift (radians). */
  const inService: Array<{ id: string; f: number; t: number; b: number; s: number }> = [];
  const triplets: Triplet[] = [];
  const rhs = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    if (reducedPos[i] !== -1) rhs[reducedPos[i]] = p[i];
  }
  for (const branch of caseData.branches) {
    if (branch.status !== 1) continue;
    const f = busIndex(branch.from, `branch "${branch.id}"`);
    const t = busIndex(branch.to, `branch "${branch.id}"`);
    if (branch.x === 0) {
      throw new Error(
        `branch "${branch.id}" has zero reactance — DC susceptance undefined, validate the case first`,
      );
    }
    const b = 1 / (branch.x * (branch.tapRatio ?? 1));
    const s = ((branch.phaseShiftDeg ?? 0) * Math.PI) / 180;
    inService.push({ id: branch.id, f, t, b, s });
    const rf = reducedPos[f];
    const rt = reducedPos[t];
    if (rf !== -1) triplets.push([rf, rf, b]);
    if (rt !== -1) triplets.push([rt, rt, b]);
    if (rf !== -1 && rt !== -1) {
      triplets.push([rf, rt, -b]);
      triplets.push([rt, rf, -b]);
    }
    if (s !== 0) {
      if (rf !== -1) rhs[rf] += b * s;
      if (rt !== -1) rhs[rt] -= b * s;
    }
  }

  // --- Solve B'th = P (SingularMatrixError propagates — see contract) -----
  const reduced = luFactorize(CSRMatrix.fromTriplets(m, m, triplets)).solve(rhs);
  const theta = new Float64Array(n); // radians, slack fixed at 0
  for (let i = 0; i < n; i++) {
    if (reducedPos[i] !== -1) theta[i] = reduced[reducedPos[i]];
  }

  // --- Result assembly -----------------------------------------------------
  const toDeg = 180 / Math.PI;
  const flowByBranch = new Map<string, number>(
    inService.map(({ id, f, t, b, s }) => [id, b * (theta[f] - theta[t] - s) * base] as const),
  );
  return {
    busAngles: caseData.buses.map((bus, i) => ({ bus: bus.id, vaDeg: theta[i] * toDeg })),
    branchFlows: caseData.branches.map((branch) => ({
      branch: branch.id,
      pMW: flowByBranch.get(branch.id) ?? 0, // out of service carries nothing
    })),
  };
}
