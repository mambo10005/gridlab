import { describe, expect, it } from "vitest";
import { CSRMatrix, SingularMatrixError, luFactorize, solve } from "../src/index.js";

function fromDense(rows: number[][]): CSRMatrix {
  const triplets: [number, number, number][] = [];
  rows.forEach((row, i) =>
    row.forEach((v, j) => {
      if (v !== 0) triplets.push([i, j, v]);
    }),
  );
  return CSRMatrix.fromTriplets(rows.length, rows[0].length, triplets);
}

function residualInf(a: CSRMatrix, x: Float64Array, b: ArrayLike<number>): number {
  const ax = a.matvec(x);
  let r = 0;
  for (let i = 0; i < ax.length; i++) r = Math.max(r, Math.abs(ax[i] - b[i]));
  return r;
}

function errInf(x: Float64Array, xTrue: ArrayLike<number>): number {
  let e = 0;
  for (let i = 0; i < x.length; i++) e = Math.max(e, Math.abs(x[i] - xTrue[i]));
  return e;
}

/** mulberry32 — deterministic seeded PRNG for reproducible random systems. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("known small systems (hand-checked b)", () => {
  it("solves a 3x3 system to 1e-12", () => {
    // A = [4 1 0; 1 3 1; 0 1 2], xTrue = [1,-2,3], b = [2,-2,4]
    const a = fromDense([
      [4, 1, 0],
      [1, 3, 1],
      [0, 1, 2],
    ]);
    const x = solve(a, Float64Array.from([2, -2, 4]));
    expect(errInf(x, [1, -2, 3])).toBeLessThanOrEqual(1e-12);
  });

  it("solves a 3x3 system with a zero diagonal (needs pivoting)", () => {
    // A = [0 2 1; 1 0 3; 4 1 0], xTrue = [1,1,1], b = [3,4,5]
    const a = fromDense([
      [0, 2, 1],
      [1, 0, 3],
      [4, 1, 0],
    ]);
    const x = solve(a, Float64Array.from([3, 4, 5]));
    expect(errInf(x, [1, 1, 1])).toBeLessThanOrEqual(1e-12);
  });

  it("solves an indefinite 3x3 system (NR-style mixed-sign diagonal)", () => {
    // A = [2 1 0; 1 -3 1; 0 1 -2], xTrue = [1,2,-1], b = [4,-6,4]
    const a = fromDense([
      [2, 1, 0],
      [1, -3, 1],
      [0, 1, -2],
    ]);
    const x = solve(a, Float64Array.from([4, -6, 4]));
    expect(errInf(x, [1, 2, -1])).toBeLessThanOrEqual(1e-12);
  });

  it("solves an indefinite 5x5 system to 1e-12", () => {
    // xTrue = [1,-1,2,0,3]; b computed by hand row by row
    const a = fromDense([
      [3, 1, 0, 0, 1],
      [1, 4, 1, 0, 0],
      [0, 1, -5, 2, 0],
      [0, 0, 2, 6, 1],
      [1, 0, 0, 1, -2],
    ]);
    const x = solve(a, Float64Array.from([5, -1, -11, 7, -5]));
    expect(errInf(x, [1, -1, 2, 0, 3])).toBeLessThanOrEqual(1e-12);
  });
});

describe("randomized power-flow-like systems (seeded)", () => {
  for (const [n, seed] of [
    [50, 1],
    [120, 2],
    [300, 3],
  ] as const) {
    it(`solves n=${n} with ~4 nnz/row, mixed-sign weighted diagonal, residual <= 1e-10`, () => {
      const rand = rng(seed);
      const triplets: [number, number, number][] = [];
      const offDiagAbsSum = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const k = 3 + Math.floor(rand() * 3); // 3..5 off-diagonal entries per row
        for (let t = 0; t < k; t++) {
          const j = Math.floor(rand() * n);
          if (j === i) continue;
          const v = 2 * rand() - 1;
          triplets.push([i, j, v]);
          offDiagAbsSum[i] += Math.abs(v);
        }
      }
      // Diagonal weighted just above the off-diagonal mass, with random sign, so
      // the system is indefinite (like an NR Jacobian) but well conditioned.
      for (let i = 0; i < n; i++) {
        const sign = rand() < 0.5 ? -1 : 1;
        triplets.push([i, i, sign * (1.05 + rand()) * (offDiagAbsSum[i] || 1)]);
      }
      const a = CSRMatrix.fromTriplets(n, n, triplets);
      const xTrue = Float64Array.from({ length: n }, () => 2 * rand() - 1);
      const b = a.matvec(xTrue);
      const x = solve(a, b);
      expect(residualInf(a, x, b)).toBeLessThanOrEqual(1e-10);
    });
  }
});

describe("IEEE-118-scale synthetic Jacobian pattern", () => {
  it("factors and solves a 234-unknown bus-branch Jacobian without pivot breakdown", () => {
    // 118 buses: bus 0 is the slack; every other bus contributes an angle unknown
    // and a voltage-magnitude unknown -> n = 2*117 = 234. Connectivity: a radial
    // chain backbone plus seeded chords, 186 branches like the real IEEE-118 case.
    const nb = 118;
    const rand = rng(118);
    const branches: [number, number][] = [];
    for (let i = 1; i < nb; i++) branches.push([i - 1, i]);
    while (branches.length < 186) {
      const i = Math.floor(rand() * nb);
      const j = Math.floor(rand() * nb);
      if (i !== j) branches.push([Math.min(i, j), Math.max(i, j)]);
    }
    const n = 2 * (nb - 1);
    // unknown index for bus k>0: angle -> k-1, vmag -> (nb-1) + (k-1)
    const idx = (bus: number, kind: 0 | 1) => kind * (nb - 1) + (bus - 1);
    const triplets: [number, number, number][] = [];
    for (const [i, j] of branches) {
      // branch admittance-like magnitudes: b in [5,50], g = b/10
      const bij = 5 + 45 * rand();
      const gij = bij / 10;
      // 2x2 quadrant blocks per branch: dP/dth, dP/dV, dQ/dth, dQ/dV
      const blocks: [0 | 1, 0 | 1, number][] = [
        [0, 0, bij],
        [0, 1, gij],
        [1, 0, -gij],
        [1, 1, bij],
      ];
      for (const [ki, kj, v] of blocks) {
        if (i !== 0 && j !== 0) {
          triplets.push([idx(i, ki), idx(j, kj), -v * (0.9 + 0.2 * rand())]);
          triplets.push([idx(j, ki), idx(i, kj), -v * (0.9 + 0.2 * rand())]);
        }
        // bus self-blocks accumulate per incident branch (duplicates summed by
        // fromTriplets); the diagonal-block terms dominate, cross terms are small
        const selfWeight = ki === kj ? 1 + 0.1 * rand() : 0.1 * rand();
        if (i !== 0) triplets.push([idx(i, ki), idx(i, kj), Math.abs(v) * selfWeight]);
        if (j !== 0) triplets.push([idx(j, ki), idx(j, kj), Math.abs(v) * selfWeight]);
      }
    }
    // shunt-like offset keeps the balanced rows away from exact singularity
    for (let k = 0; k < n; k++) triplets.push([k, k, 0.5]);
    const a = CSRMatrix.fromTriplets(n, n, triplets);
    expect(a.nnz).toBeGreaterThan(4 * n); // genuinely sparse but coupled
    const xTrue = Float64Array.from({ length: n }, () => 2 * rand() - 1);
    const b = a.matvec(xTrue);
    const lu = luFactorize(a);
    const x = lu.solve(b);
    for (let k = 0; k < n; k++) expect(Number.isFinite(x[k])).toBe(true);
    expect(residualInf(a, x, b)).toBeLessThanOrEqual(1e-10);
  });
});

describe("re-factorization access pattern (NR loop)", () => {
  it("solves repeatedly with fresh factorizations on a fixed sparsity pattern", () => {
    const base = [
      [4, 1, 0],
      [1, 3, 1],
      [0, 1, 2],
    ];
    for (let iter = 1; iter <= 3; iter++) {
      const a = fromDense(base.map((row) => row.map((v) => v * iter)));
      const b = a.matvec(Float64Array.from([1, 1, 1]));
      const x = luFactorize(a).solve(b);
      expect(errInf(x, [1, 1, 1])).toBeLessThanOrEqual(1e-12);
    }
  });
});

describe("singular matrices", () => {
  it("throws SingularMatrixError on a structurally singular matrix (zero row)", () => {
    const a = CSRMatrix.fromTriplets(3, 3, [
      [0, 0, 1],
      [0, 1, 2],
      [2, 2, 3],
    ]); // row 1 empty
    expect(() => solve(a, Float64Array.from([1, 1, 1]))).toThrow(SingularMatrixError);
  });

  it("throws SingularMatrixError on a numerically singular matrix (duplicate rows)", () => {
    const a = fromDense([
      [1, 2, 3],
      [1, 2, 3],
      [4, 5, 6],
    ]);
    expect(() => solve(a, Float64Array.from([1, 1, 1]))).toThrow(SingularMatrixError);
  });

  it("names the error class for callers that match on error.name", () => {
    const a = fromDense([[0]]);
    try {
      solve(a, Float64Array.from([1]));
      expect.unreachable("solve should have thrown");
    } catch (e) {
      expect((e as Error).name).toBe("SingularMatrixError");
    }
  });

  it("rejects non-square matrices", () => {
    const a = CSRMatrix.fromTriplets(2, 3, [[0, 0, 1]]);
    expect(() => luFactorize(a)).toThrow(/square/);
  });

  it("rejects b of the wrong length", () => {
    const a = fromDense([[1]]);
    expect(() => solve(a, Float64Array.from([1, 2]))).toThrow(/length/);
  });
});
