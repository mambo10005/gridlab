import type { Case } from "@gridlab/schema";
import { solveAcPf, type AcPfResult } from "./solveAcPf.js";
import { solveDcPf } from "./solveDcPf.js";

/**
 * Shared parity-check logic for W1 AC-4 / AC-5 — ONE implementation consumed
 * by two runtimes: the Node suite (packages/engine-pf/test) and the S8
 * browser harness (e2e/), which re-runs the same checks on the built bundle
 * in a real Chromium. Everything here is engine-independent reference
 * arithmetic (dense complex power flow, dense DC solve) plus the verdict
 * runners that compare the engine against it; moving it out of the test files
 * is what guarantees the browser stage cannot drift from the Node stage.
 *
 * Bands, gate, and case roles are specified in W1-R5 (amended 2026-08-19);
 * the full derivation narrative lives in test/solveAcPf.test.ts and
 * test/solveDcPf.test.ts headers.
 */

/** Max |VM| parity error, pu (W1-R5 band, reference-data precision). */
export const VM_TOL_PU = 2e-3;
/** Max |VA| parity error, deg, slack-relative (W1-R5 band). */
export const VA_TOL_DEG = 0.5;
/** Reference-quality gate threshold (stored-column self-mismatch), MVA. */
export const GATE_MVA = 5;
/** Self-consistency tolerance, pu (dense re-check of engine output). */
export const SELF_CONSISTENCY_TOL_PU = 1e-6;
/** Engine-vs-dense DC verification tolerance (angles deg / flows MW). */
export const DC_DENSE_TOL = 1e-10;

const DEG = 180 / Math.PI;

/** Stored VM/VA reference columns, straight from the verbatim mpc.bus matrix. */
export function storedSolution(source: string): Map<string, { vm: number; va: number }> {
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
// Independent dense complex reference implementation. Same MATPOWER branch
// model as the engine, entirely different arithmetic path (dense, complex).
// ---------------------------------------------------------------------------

export interface Cx {
  re: number;
  im: number;
}
export const cx = (re: number, im: number): Cx => ({ re, im });
export const cAdd = (a: Cx, b: Cx): Cx => cx(a.re + b.re, a.im + b.im);
export const cSub = (a: Cx, b: Cx): Cx => cx(a.re - b.re, a.im - b.im);
export const cMul = (a: Cx, b: Cx): Cx => cx(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re);
export const cConj = (a: Cx): Cx => cx(a.re, -a.im);
export const cDiv = (a: Cx, b: Cx): Cx => {
  const d = b.re * b.re + b.im * b.im;
  return cx((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d);
};
export const cPolar = (mag: number, angRad: number): Cx => cx(mag * Math.cos(angRad), mag * Math.sin(angRad));

/** Per-branch two-port admittance blocks, MATPOWER model (fixed tap + shift). */
export function branchBlocks(branch: Case["branches"][number]): { yff: Cx; yft: Cx; ytf: Cx; ytt: Cx } {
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
export function specifiedInjection(c: Case): Map<string, Cx> {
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
export function calculatedInjection(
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
 * slack keeps both free; buses pinned at a Q limit inject the limit, so their
 * reactive balance is asserted by the enforcement tests instead). Returns the
 * violations; a wrong Y-bus, wrong mismatch, or fudged result cannot come
 * back empty, because everything is recomputed densely from the Case alone.
 */
export function selfConsistencyViolations(
  c: Case,
  result: AcPfResult,
  tolPu: number,
): Array<{ bus: string; kind: "P" | "Q"; mismatchPu: number }> {
  const vm = new Map(result.busVoltages.map((b) => [b.bus, b.vmPu]));
  const va = new Map(result.busVoltages.map((b) => [b.bus, b.vaDeg]));
  const sCalc = calculatedInjection(c, vm, va);
  const sSpec = specifiedInjection(c);
  const pvBuses = new Set(
    c.buses
      .filter((b) => b.type === "pv" && c.generators.some((g) => g.bus === b.id && g.status === 1))
      .map((b) => b.id),
  );
  for (const id of result.qLimits?.limitedBuses ?? []) pvBuses.add(id);
  const out: Array<{ bus: string; kind: "P" | "Q"; mismatchPu: number }> = [];
  for (const bus of c.buses) {
    if (bus.type === "slack") continue;
    const dp = Math.abs(sCalc.get(bus.id)!.re - sSpec.get(bus.id)!.re);
    if (dp >= tolPu) out.push({ bus: bus.id, kind: "P", mismatchPu: dp });
    if (!pvBuses.has(bus.id)) {
      const dq = Math.abs(sCalc.get(bus.id)!.im - sSpec.get(bus.id)!.im);
      if (dq >= tolPu) out.push({ bus: bus.id, kind: "Q", mismatchPu: dq });
    }
  }
  return out;
}

/**
 * Reference-quality gate (W1-R5): buses whose STORED columns violate the
 * case's own equations by more than the threshold, with the worst magnitude.
 * Engine-independent by construction — only the Case and the stored columns
 * enter the computation.
 */
export function referenceQualityGate(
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
// Independent dense DC reference. Straight loops over the Case, dense B',
// Gaussian elimination with partial pivoting — no code shared with the
// engine (which goes through @gridlab/numerics CSR/LU).
// ---------------------------------------------------------------------------

export function denseDcReference(c: Case): {
  vaDegByBus: Map<string, number>;
  pMWByBranch: Map<string, number>;
  /** Net specified injection per bus, pu (gens - loads - gs shunts). */
  pSpecPuByBus: Map<string, number>;
} {
  const n = c.buses.length;
  const indexOf = new Map(c.buses.map((b, i) => [b.id, i] as const));

  // Specified injections, pu: in-service gens minus loads minus gsMW shunts.
  const p: number[] = new Array(n).fill(0);
  for (const g of c.generators) {
    if (g.status !== 1) continue;
    p[indexOf.get(g.bus)!]! += g.pMW / c.baseMVA;
  }
  for (const l of c.loads) p[indexOf.get(l.bus)!]! -= l.pMW / c.baseMVA;
  for (const s of c.shunts) p[indexOf.get(s.bus)!]! -= s.gsMW / c.baseMVA;
  const pSpecPuByBus = new Map(c.buses.map((b, i) => [b.id, p[i]!] as const));

  // Dense B' and the phase-shift equivalent injections.
  const B: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const rhs = p.slice();
  for (const br of c.branches) {
    if (br.status !== 1) continue;
    const f = indexOf.get(br.from)!;
    const t = indexOf.get(br.to)!;
    const b = 1 / (br.x * (br.tapRatio ?? 1));
    const s = ((br.phaseShiftDeg ?? 0) * Math.PI) / 180;
    B[f]![f]! += b;
    B[t]![t]! += b;
    B[f]![t]! -= b;
    B[t]![f]! -= b;
    // f = b*(th_f - th_t - s): the constant term moves to the RHS.
    rhs[f]! += b * s;
    rhs[t]! -= b * s;
  }

  // Slack-reduced dense solve, Gaussian elimination with partial pivoting.
  const slack = c.buses.findIndex((b) => b.type === "slack");
  const keep = [...Array(n).keys()].filter((i) => i !== slack);
  const m = keep.length;
  const a: number[][] = keep.map((i) => [...keep.map((j) => B[i]![j]!), rhs[i]!]);
  for (let k = 0; k < m; k++) {
    let piv = k;
    for (let r = k + 1; r < m; r++) {
      if (Math.abs(a[r]![k]!) > Math.abs(a[piv]![k]!)) piv = r;
    }
    [a[k], a[piv]] = [a[piv]!, a[k]!];
    if (a[k]![k]! === 0) throw new Error("dense reference: singular B'");
    for (let r = k + 1; r < m; r++) {
      const factor = a[r]![k]! / a[k]![k]!;
      for (let col = k; col <= m; col++) a[r]![col]! -= factor * a[k]![col]!;
    }
  }
  const x = new Array<number>(m).fill(0);
  for (let k = m - 1; k >= 0; k--) {
    let sum = a[k]![m]!;
    for (let col = k + 1; col < m; col++) sum -= a[k]![col]! * x[col]!;
    x[k] = sum / a[k]![k]!;
  }
  const theta = new Array<number>(n).fill(0);
  keep.forEach((i, k) => (theta[i] = x[k]!));

  const vaDegByBus = new Map(c.buses.map((b, i) => [b.id, theta[i]! * DEG] as const));
  const pMWByBranch = new Map<string, number>();
  for (const br of c.branches) {
    if (br.status !== 1) {
      pMWByBranch.set(br.id, 0);
      continue;
    }
    const f = indexOf.get(br.from)!;
    const t = indexOf.get(br.to)!;
    const b = 1 / (br.x * (br.tapRatio ?? 1));
    const s = ((br.phaseShiftDeg ?? 0) * Math.PI) / 180;
    pMWByBranch.set(br.id, b * (theta[f]! - theta[t]! - s) * c.baseMVA);
  }
  return { vaDegByBus, pMWByBranch, pSpecPuByBus };
}

// ---------------------------------------------------------------------------
// Verdict runners — the exact comparisons AC-4 / AC-5 require, shared so the
// Node suite and the browser harness cannot diverge. Each returns a plain
// JSON-serializable verdict; the caller (Vitest or Playwright) asserts on it.
// ---------------------------------------------------------------------------

export interface AcParityVerdict {
  name: string;
  /** True when the stored columns are all VM=1/VA=0 — not a usable reference. */
  flatReference: boolean;
  converged: boolean;
  iterations: number;
  qLimitRounds: number;
  qLimitedBuses: string[];
  gateExclusions: Array<{ bus: string; worstMVA: number }>;
  /** ceil(5% of buses): more exclusions than this fails the case. */
  gateCap: number;
  gateOverflow: boolean;
  maxVmErrPu: number;
  maxVaErrDeg: number;
  vmTolPu: number;
  vaTolDeg: number;
  pass: boolean;
}

/**
 * AC-4 column parity for one case: Q-limit enforcement ON, stored columns as
 * reference, 5-MVA gate, bands 2e-3 pu / 0.5 deg slack-relative.
 */
export function checkAcParity(name: string, source: string, c: Case): AcParityVerdict {
  const reference = storedSolution(source);

  // Guard: a reference must be a solved point, not a flat start.
  const flatReference = [...reference.values()].every((r) => r.vm === 1 && r.va === 0);

  const result = solveAcPf(c, { enforceQLimits: true });

  const slackId = c.buses.find((b) => b.type === "slack")!.id;
  const computed = new Map(result.busVoltages.map((b) => [b.bus, b]));
  const slackVaStored = reference.get(slackId)!.va;
  const slackVaComputed = computed.get(slackId)!.vaDeg;

  const gateExclusions = referenceQualityGate(c, reference);
  const excluded = new Set(gateExclusions.map((e) => e.bus));
  // A gate that silently ate the network would be a false green.
  const gateCap = Math.ceil(0.05 * c.buses.length);
  const gateOverflow = excluded.size > gateCap;

  let maxVmErrPu = 0;
  let maxVaErrDeg = 0;
  for (const bus of c.buses) {
    if (excluded.has(bus.id)) continue;
    const got = computed.get(bus.id)!;
    const want = reference.get(bus.id)!;
    maxVmErrPu = Math.max(maxVmErrPu, Math.abs(got.vmPu - want.vm));
    maxVaErrDeg = Math.max(
      maxVaErrDeg,
      Math.abs(got.vaDeg - slackVaComputed - (want.va - slackVaStored)),
    );
  }
  return {
    name,
    flatReference,
    converged: result.converged,
    iterations: result.iterations,
    qLimitRounds: result.qLimits!.rounds,
    qLimitedBuses: result.qLimits!.limitedBuses,
    gateExclusions,
    gateCap,
    gateOverflow,
    maxVmErrPu,
    maxVaErrDeg,
    vmTolPu: VM_TOL_PU,
    vaTolDeg: VA_TOL_DEG,
    pass:
      !flatReference &&
      result.converged &&
      !gateOverflow &&
      maxVmErrPu <= VM_TOL_PU &&
      maxVaErrDeg <= VA_TOL_DEG,
  };
}

export interface SelfConsistencyVerdict {
  name: string;
  enforceQLimits: boolean;
  converged: boolean;
  iterations: number;
  tolPu: number;
  violations: Array<{ bus: string; kind: "P" | "Q"; mismatchPu: number }>;
  pass: boolean;
}

/** Dense self-consistency of the engine's own solution (default 1e-6 pu). */
export function checkAcSelfConsistency(
  name: string,
  c: Case,
  enforceQLimits: boolean,
  tolPu: number = SELF_CONSISTENCY_TOL_PU,
): SelfConsistencyVerdict {
  const result = solveAcPf(c, { enforceQLimits });
  const violations = result.converged ? selfConsistencyViolations(c, result, tolPu) : [];
  return {
    name,
    enforceQLimits,
    converged: result.converged,
    iterations: result.iterations,
    tolPu,
    violations,
    pass: result.converged && violations.length === 0,
  };
}

export interface DcDenseVerdict {
  name: string;
  maxAngleErrDeg: number;
  worstAngleBus: string | null;
  maxFlowErrMW: number;
  worstFlowBranch: string | null;
  tol: number;
  pass: boolean;
}

/** AC-5: engine DC solve vs the in-test dense solve, 1e-10 on angles and flows. */
export function checkDcDense(name: string, c: Case): DcDenseVerdict {
  const result = solveDcPf(c);
  const dense = denseDcReference(c);
  let maxAngleErrDeg = 0;
  let worstAngleBus: string | null = null;
  for (const { bus, vaDeg } of result.busAngles) {
    const err = Math.abs(vaDeg - dense.vaDegByBus.get(bus)!);
    if (err > maxAngleErrDeg) {
      maxAngleErrDeg = err;
      worstAngleBus = bus;
    }
  }
  let maxFlowErrMW = 0;
  let worstFlowBranch: string | null = null;
  for (const { branch, pMW } of result.branchFlows) {
    const err = Math.abs(pMW - dense.pMWByBranch.get(branch)!);
    if (err > maxFlowErrMW) {
      maxFlowErrMW = err;
      worstFlowBranch = branch;
    }
  }
  return {
    name,
    maxAngleErrDeg,
    worstAngleBus,
    maxFlowErrMW,
    worstFlowBranch,
    tol: DC_DENSE_TOL,
    pass: maxAngleErrDeg < DC_DENSE_TOL && maxFlowErrMW < DC_DENSE_TOL,
  };
}
