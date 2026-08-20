import { CSRMatrix, SingularMatrixError, luFactorize, type Triplet } from "@gridlab/numerics";
import type { Case } from "@gridlab/schema";
import type { PfAcParams, PfAcResult } from "@gridlab/solver-port";

/** Convergence tolerance on the infinity norm of the power mismatch, pu. */
export const DEFAULT_TOLERANCE = 1e-8;
/** Iteration cap before the engine reports non-convergence. */
export const DEFAULT_MAX_ITERATIONS = 20;
/** Outer-loop cap on Q-limit enforcement rounds (WA-11). */
export const DEFAULT_MAX_QLIMIT_ROUNDS = 10;

/** Outcome of Q-limit enforcement — present iff `enforceQLimits` was true. */
export interface AcQLimitInfo {
  /** False when the PV/PQ partition still oscillated at the round cap. */
  settled: boolean;
  /** Enforcement rounds that triggered a re-solve (0: first solve was clean). */
  rounds: number;
  /** Buses pinned at a generator Q limit in the final solution, bus order. */
  limitedBuses: string[];
  /** Diagnostic on non-settlement. */
  message?: string;
}

/** The pf.ac payload, plus engine-level Q-limit diagnostics when enforced. */
export type AcPfResult = PfAcResult & { qLimits?: AcQLimitInfo };

/**
 * Full Newton-Raphson AC power flow in polar form (W1-R5 / AC-4).
 *
 * Model contract:
 * - Y-bus from in-service branches (r, x, line-charging b, fixed tapRatio and
 *   phaseShiftDeg, MATPOWER convention: tap on the from side, a = t*e^{j*shift})
 *   plus fixed bus shunts ((gsMW + j*bsMVAr) / baseMVA on the diagonal).
 * - Specified injections: in-service generators minus loads, pu on baseMVA.
 * - Single slack: |V| from its first in-service generator setpoint (1.0 when
 *   it has none), angle fixed at 0 — Case v1 carries no bus angles, so the
 *   angle reference is the engine's choice. PV buses hold |V| at the first
 *   in-service generator's vSetpointPu; a PV bus with no in-service generator
 *   degrades to PQ.
 * - Flat start: PQ buses 1.0 at 0 rad, PV/slack at setpoints. Full Jacobian
 *   rebuilt and LU-factorized (sparse, @gridlab/numerics) every iteration.
 * - Q-limit enforcement (params.enforceQLimits, default false; W1-R5 amended
 *   2026-08-19): outer-loop PV->PQ switching. After each solve, a PV bus
 *   whose aggregate in-service generator Q lies outside [sum qMin, sum qMax]
 *   is pinned as PQ at the violated limit; a pinned bus switches back to PV
 *   when its solved voltage crosses the setpoint from the limited side
 *   (pinned at qMax and V above setpoint, or at qMin and V below). Rounds are
 *   warm-started from the previous solution and capped; a partition still
 *   oscillating at the cap reports converged:false with a diagnostic. The
 *   slack bus is never converted.
 *
 * Numerical failure (iteration cap, singular Jacobian, non-finite state)
 * reports `converged: false` with the last usable iterate — never a throw.
 * Structural invalidity (no slack bus, dangling reference) is a programming
 * error here: callers are expected to have passed schema validation, and the
 * engine throws a plain Error in that case.
 */
export function solveAcPf(caseData: Case, params?: PfAcParams): AcPfResult {
  const tolerance = params?.tolerance ?? DEFAULT_TOLERANCE;
  const maxIterations = params?.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const enforceQLimits = params?.enforceQLimits ?? false;

  const n = caseData.buses.length;
  const indexOf = new Map<string, number>(caseData.buses.map((b, i) => [b.id, i] as const));
  const busIndex = (id: string, kind: string): number => {
    const i = indexOf.get(id);
    if (i === undefined) throw new Error(`${kind} references unknown bus "${id}" — validate the case first`);
    return i;
  };

  // --- Specified injections (pu), gen/load split for Q-limit pinning ------
  const pSpec = new Float64Array(n);
  const qSpec = new Float64Array(n);
  /** Load-only reactive contribution (negative of consumption), pu. */
  const qLoadSpec = new Float64Array(n);
  /** Aggregate in-service generator Q range per bus, pu. */
  const qMinPu = new Float64Array(n);
  const qMaxPu = new Float64Array(n);
  for (const gen of caseData.generators) {
    if (gen.status !== 1) continue;
    const i = busIndex(gen.bus, `generator "${gen.id}"`);
    pSpec[i] += gen.pMW / caseData.baseMVA;
    qSpec[i] += gen.qMVAr / caseData.baseMVA;
    qMinPu[i] += gen.qMinMVAr / caseData.baseMVA;
    qMaxPu[i] += gen.qMaxMVAr / caseData.baseMVA;
  }
  for (const load of caseData.loads) {
    const i = busIndex(load.bus, `load "${load.id}"`);
    pSpec[i] -= load.pMW / caseData.baseMVA;
    qSpec[i] -= load.qMVAr / caseData.baseMVA;
    qLoadSpec[i] -= load.qMVAr / caseData.baseMVA;
  }

  /** First in-service generator setpoint per bus index, NaN when none. */
  const setpoint = new Float64Array(n).fill(Number.NaN);
  for (const gen of caseData.generators) {
    if (gen.status !== 1) continue;
    const i = indexOf.get(gen.bus)!;
    if (Number.isNaN(setpoint[i])) setpoint[i] = gen.vSetpointPu;
  }

  const slackIdx = caseData.buses.findIndex((b) => b.type === "slack");
  if (slackIdx === -1) throw new Error("case has no slack bus — validate the case first");
  /** true for buses whose |V| is held fixed absent pinning (slack + effective PV). */
  const isControlled = caseData.buses.map(
    (b, i) => b.type === "slack" || (b.type === "pv" && !Number.isNaN(setpoint[i])),
  );

  const ybus = buildYbus(caseData, busIndex);

  // --- Flat start (round 1); later rounds warm-start from the last solve --
  const vm = new Float64Array(n);
  const va = new Float64Array(n); // radians, slack fixed at 0
  for (let i = 0; i < n; i++) {
    vm[i] = isControlled[i] && !Number.isNaN(setpoint[i]) ? setpoint[i] : 1.0;
  }
  const pCalc = new Float64Array(n);
  const qCalc = new Float64Array(n);

  /** busIdx -> pinned net-injection qSpec (pu); pinned buses solve as PQ. */
  const pinned = new Map<number, { q: number; side: "max" | "min" }>();

  const runNr = (): { converged: boolean; iterations: number } =>
    newtonRaphson(
      n, slackIdx, isControlled, pinned, ybus, pSpec, qSpec, vm, va, pCalc, qCalc,
      tolerance, maxIterations,
    );

  let inner = runNr();
  let totalIterations = inner.iterations;
  let rounds = 0;
  let settled = true;
  let message: string | undefined;

  if (enforceQLimits) {
    const eps = 1e-9; // pu, keeps exact-at-limit solutions from flapping
    while (inner.converged) {
      let changed = false;
      for (let i = 0; i < n; i++) {
        if (i === slackIdx || caseData.buses[i].type !== "pv" || !isControlled[i]) continue;
        const pin = pinned.get(i);
        if (pin === undefined) {
          const qGen = qCalc[i] - qLoadSpec[i];
          if (qGen > qMaxPu[i] + eps) {
            pinned.set(i, { q: qMaxPu[i] + qLoadSpec[i], side: "max" });
            changed = true;
          } else if (qGen < qMinPu[i] - eps) {
            pinned.set(i, { q: qMinPu[i] + qLoadSpec[i], side: "min" });
            changed = true;
          }
        } else if (
          (pin.side === "max" && vm[i] > setpoint[i] + eps) ||
          (pin.side === "min" && vm[i] < setpoint[i] - eps)
        ) {
          // The limit stopped binding: restore voltage control.
          pinned.delete(i);
          vm[i] = setpoint[i];
          changed = true;
        }
      }
      if (!changed) break;
      if (rounds === DEFAULT_MAX_QLIMIT_ROUNDS) {
        settled = false;
        message = `Q-limit enforcement did not settle within ${DEFAULT_MAX_QLIMIT_ROUNDS} rounds`;
        break;
      }
      rounds++;
      inner = runNr(); // warm start: vm/va carry the previous solution
      totalIterations += inner.iterations;
    }
  }

  const result = buildResult(
    caseData, ybus, indexOf, slackIdx, vm, va, pCalc, qCalc,
    inner.converged && settled, totalIterations,
  );
  if (enforceQLimits) {
    const limitedBuses = caseData.buses.filter((_, i) => pinned.has(i)).map((b) => b.id);
    result.qLimits = message === undefined
      ? { settled, rounds, limitedBuses }
      : { settled, rounds, limitedBuses, message };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Inner Newton-Raphson solve over the current PV/PQ partition
// ---------------------------------------------------------------------------

function newtonRaphson(
  n: number,
  slackIdx: number,
  isControlled: boolean[],
  pinned: Map<number, { q: number; side: "max" | "min" }>,
  ybus: Ybus,
  pSpec: Float64Array,
  qSpec: Float64Array,
  vm: Float64Array,
  va: Float64Array,
  pCalc: Float64Array,
  qCalc: Float64Array,
  tolerance: number,
  maxIterations: number,
): { converged: boolean; iterations: number } {
  /** Effective reactive target: pinned buses override their generator Q. */
  const qTarget = (i: number): number => pinned.get(i)?.q ?? qSpec[i];
  const holdsVoltage = (i: number): boolean => isControlled[i] && !pinned.has(i);

  // State layout: [theta at non-slack; vm at non-voltage-holding].
  const thetaPos = new Int32Array(n).fill(-1);
  const vPos = new Int32Array(n).fill(-1);
  const nonSlack: number[] = [];
  const pqBuses: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i === slackIdx) continue;
    thetaPos[i] = nonSlack.length;
    nonSlack.push(i);
  }
  for (let i = 0; i < n; i++) {
    if (holdsVoltage(i)) continue;
    vPos[i] = nonSlack.length + pqBuses.length;
    pqBuses.push(i);
  }
  const unknowns = nonSlack.length + pqBuses.length;

  const computeInjections = (): void => {
    for (let i = 0; i < n; i++) {
      const { cols, g, b } = ybus.rows[i];
      let p = 0;
      let q = 0;
      for (let k = 0; k < cols.length; k++) {
        const j = cols[k];
        const angle = va[i] - va[j];
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        p += vm[j] * (g[k] * cos + b[k] * sin);
        q += vm[j] * (g[k] * sin - b[k] * cos);
      }
      pCalc[i] = vm[i] * p;
      qCalc[i] = vm[i] * q;
    }
  };

  const mismatch = new Float64Array(unknowns);
  const fillMismatch = (): number => {
    let worst = 0;
    for (const i of nonSlack) {
      const dp = pSpec[i] - pCalc[i];
      mismatch[thetaPos[i]] = dp;
      worst = Math.max(worst, Math.abs(dp));
    }
    for (const i of pqBuses) {
      const dq = qTarget(i) - qCalc[i];
      mismatch[vPos[i]] = dq;
      worst = Math.max(worst, Math.abs(dq));
    }
    return worst;
  };

  let converged = false;
  let iterations = 0;
  computeInjections();
  for (let iter = 0; iter <= maxIterations; iter++) {
    const worst = fillMismatch();
    if (!Number.isFinite(worst)) break; // diverged into NaN/Inf: report last count
    if (worst < tolerance) {
      converged = true;
      iterations = iter;
      break;
    }
    if (iter === maxIterations) {
      iterations = iter;
      break;
    }

    const triplets: Triplet[] = [];
    for (let i = 0; i < n; i++) {
      const rowP = thetaPos[i];
      const rowQ = vPos[i];
      if (rowP === -1 && rowQ === -1) continue;
      const { cols, g, b } = ybus.rows[i];
      for (let k = 0; k < cols.length; k++) {
        const j = cols[k];
        if (i === j) {
          // Diagonal blocks, standard polar NR expressions.
          if (rowP !== -1) {
            triplets.push([rowP, thetaPos[i], -qCalc[i] - b[k] * vm[i] * vm[i]]);
            if (vPos[i] !== -1) triplets.push([rowP, vPos[i], pCalc[i] / vm[i] + g[k] * vm[i]]);
          }
          if (rowQ !== -1) {
            triplets.push([rowQ, thetaPos[i], pCalc[i] - g[k] * vm[i] * vm[i]]);
            triplets.push([rowQ, vPos[i], qCalc[i] / vm[i] - b[k] * vm[i]]);
          }
          continue;
        }
        const angle = va[i] - va[j];
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const gc_bs = g[k] * cos + b[k] * sin; // G cos + B sin
        const gs_bc = g[k] * sin - b[k] * cos; // G sin - B cos
        if (rowP !== -1) {
          if (thetaPos[j] !== -1) triplets.push([rowP, thetaPos[j], vm[i] * vm[j] * gs_bc]);
          if (vPos[j] !== -1) triplets.push([rowP, vPos[j], vm[i] * gc_bs]);
        }
        if (rowQ !== -1) {
          if (thetaPos[j] !== -1) triplets.push([rowQ, thetaPos[j], -vm[i] * vm[j] * gc_bs]);
          if (vPos[j] !== -1) triplets.push([rowQ, vPos[j], vm[i] * gs_bc]);
        }
      }
    }

    let step: Float64Array;
    try {
      step = luFactorize(CSRMatrix.fromTriplets(unknowns, unknowns, triplets)).solve(mismatch);
    } catch (error) {
      if (error instanceof SingularMatrixError) {
        iterations = iter;
        break; // converged stays false; last iterate is reported
      }
      throw error;
    }
    for (const i of nonSlack) va[i] += step[thetaPos[i]];
    for (const i of pqBuses) vm[i] += step[vPos[i]];
    computeInjections();
    iterations = iter + 1;
  }
  return { converged, iterations };
}

// ---------------------------------------------------------------------------
// Y-bus assembly
// ---------------------------------------------------------------------------

interface YbusRow {
  cols: number[];
  g: number[];
  b: number[];
}

/** Complex two-port admittance blocks of one in-service branch. */
interface BranchBlocks {
  fromIdx: number;
  toIdx: number;
  gff: number; bff: number;
  gft: number; bft: number;
  gtf: number; btf: number;
  gtt: number; btt: number;
}

interface Ybus {
  rows: YbusRow[];
  /** Blocks per branch id — only in-service branches appear. */
  blocks: Map<string, BranchBlocks>;
}

function buildYbus(caseData: Case, busIndex: (id: string, kind: string) => number): Ybus {
  const n = caseData.buses.length;
  const acc = new Map<number, { g: number; b: number }>();
  const add = (row: number, col: number, g: number, b: number): void => {
    const key = row * n + col;
    const cell = acc.get(key);
    if (cell === undefined) {
      acc.set(key, { g, b });
    } else {
      cell.g += g;
      cell.b += b;
    }
  };

  const blocks = new Map<string, BranchBlocks>();
  for (const branch of caseData.branches) {
    if (branch.status !== 1) continue;
    const f = busIndex(branch.from, `branch "${branch.id}"`);
    const t = busIndex(branch.to, `branch "${branch.id}"`);
    // Series admittance ys = 1/(r + jx); charging jb/2; tap a = tap*e^{j*shift}.
    const d = branch.r * branch.r + branch.x * branch.x;
    const gs = branch.r / d;
    const bs = -branch.x / d;
    const bc = branch.b / 2;
    const tap = branch.tapRatio ?? 1;
    const shift = ((branch.phaseShiftDeg ?? 0) * Math.PI) / 180;
    const cosS = Math.cos(shift);
    const sinS = Math.sin(shift);
    const t2 = tap * tap;
    // yff = (ys + j*bc) / tap^2 ; ytt = ys + j*bc
    const gff = gs / t2;
    const bff = (bs + bc) / t2;
    const gtt = gs;
    const btt = bs + bc;
    // yft = -ys / conj(a) = -(ys) * e^{j*shift} / tap
    const gft = -(gs * cosS - bs * sinS) / tap;
    const bft = -(gs * sinS + bs * cosS) / tap;
    // ytf = -ys / a = -(ys) * e^{-j*shift} / tap
    const gtf = -(gs * cosS + bs * sinS) / tap;
    const btf = -(bs * cosS - gs * sinS) / tap;

    add(f, f, gff, bff);
    add(f, t, gft, bft);
    add(t, f, gtf, btf);
    add(t, t, gtt, btt);
    blocks.set(branch.id, { fromIdx: f, toIdx: t, gff, bff, gft, bft, gtf, btf, gtt, btt });
  }

  for (const shunt of caseData.shunts) {
    const i = busIndex(shunt.bus, `shunt "${shunt.id}"`);
    add(i, i, shunt.gsMW / caseData.baseMVA, shunt.bsMVAr / caseData.baseMVA);
  }

  const rows: YbusRow[] = Array.from({ length: n }, () => ({ cols: [], g: [], b: [] }));
  for (const key of [...acc.keys()].sort((a, b) => a - b)) {
    const cell = acc.get(key)!;
    const row = rows[Math.floor(key / n)];
    row.cols.push(key % n);
    row.g.push(cell.g);
    row.b.push(cell.b);
  }
  return { rows, blocks };
}

// ---------------------------------------------------------------------------
// Result assembly
// ---------------------------------------------------------------------------

function buildResult(
  caseData: Case,
  ybus: Ybus,
  indexOf: Map<string, number>,
  slackIdx: number,
  vm: Float64Array,
  va: Float64Array,
  pCalc: Float64Array,
  qCalc: Float64Array,
  converged: boolean,
  iterations: number,
): AcPfResult {
  const toDeg = 180 / Math.PI;
  const base = caseData.baseMVA;

  const busVoltages = caseData.buses.map((bus) => ({
    bus: bus.id,
    vmPu: vm[indexOf.get(bus.id)!],
    vaDeg: va[indexOf.get(bus.id)!] * toDeg,
  }));

  const branchFlows = caseData.branches.map((branch) => {
    const blocksEntry = ybus.blocks.get(branch.id);
    if (blocksEntry === undefined) {
      // Out of service: carries nothing.
      return { branch: branch.id, pFromMW: 0, qFromMVAr: 0, pToMW: 0, qToMVAr: 0 };
    }
    const { fromIdx: f, toIdx: t, gff, bff, gft, bft, gtf, btf, gtt, btt } = blocksEntry;
    const vfRe = vm[f] * Math.cos(va[f]);
    const vfIm = vm[f] * Math.sin(va[f]);
    const vtRe = vm[t] * Math.cos(va[t]);
    const vtIm = vm[t] * Math.sin(va[t]);
    // If = yff*Vf + yft*Vt ; Sf = Vf * conj(If)
    const ifRe = gff * vfRe - bff * vfIm + gft * vtRe - bft * vtIm;
    const ifIm = gff * vfIm + bff * vfRe + gft * vtIm + bft * vtRe;
    const itRe = gtf * vfRe - btf * vfIm + gtt * vtRe - btt * vtIm;
    const itIm = gtf * vfIm + btf * vfRe + gtt * vtIm + btt * vtRe;
    return {
      branch: branch.id,
      pFromMW: (vfRe * ifRe + vfIm * ifIm) * base,
      qFromMVAr: (vfIm * ifRe - vfRe * ifIm) * base,
      pToMW: (vtRe * itRe + vtIm * itIm) * base,
      qToMVAr: (vtIm * itRe - vtRe * itIm) * base,
    };
  });

  return {
    converged,
    iterations,
    busVoltages,
    branchFlows,
    slack: {
      bus: caseData.buses[slackIdx].id,
      pMW: pCalc[slackIdx] * base,
      qMVAr: qCalc[slackIdx] * base,
    },
  };
}
