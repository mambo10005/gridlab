import { CSRMatrix } from "./csr.js";

/** Thrown when factorization meets a structurally or numerically singular matrix. */
export class SingularMatrixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SingularMatrixError";
  }
}

export interface LUOptions {
  /**
   * Threshold in (0, 1] for diagonal-preferring partial pivoting: the original
   * diagonal entry is kept as pivot when |a_kk| >= threshold * max|candidate|.
   * The default 1.0 is strict partial pivoting (max-magnitude row), the most
   * robust choice; lower values trade stability for less fill.
   */
  pivotThreshold?: number;
}

/**
 * Sparse LU factors of a square matrix, PA = LU with row permutation P.
 *
 * Newton-Raphson usage: the Jacobian's sparsity pattern is fixed across
 * iterations but its values change, so call {@link luFactorize} on each new
 * Jacobian and `solve` once per factorization. Factorization is a single
 * left-looking pass (no separate symbolic phase to cache), so re-factorizing
 * per iteration is the intended access pattern at 300-bus scale.
 */
export class SparseLU {
  private readonly n: number;
  private readonly lp: Int32Array;
  private readonly li: Int32Array;
  private readonly lx: Float64Array;
  private readonly up: Int32Array;
  private readonly ui: Int32Array;
  private readonly ux: Float64Array;
  /** pinv[originalRow] = pivot step at which that row was chosen. */
  private readonly pinv: Int32Array;

  /** @internal — construct via {@link luFactorize}. */
  constructor(
    n: number,
    lp: Int32Array,
    li: Int32Array,
    lx: Float64Array,
    up: Int32Array,
    ui: Int32Array,
    ux: Float64Array,
    pinv: Int32Array,
  ) {
    this.n = n;
    this.lp = lp;
    this.li = li;
    this.lx = lx;
    this.up = up;
    this.ui = ui;
    this.ux = ux;
    this.pinv = pinv;
  }

  /** Solve A x = b using the stored factors. Returns a fresh vector. */
  solve(b: ArrayLike<number>): Float64Array {
    const { n, lp, li, lx, up, ui, ux, pinv } = this;
    if (b.length !== n) {
      throw new RangeError(`vector length ${b.length} does not match matrix size ${n}`);
    }
    const x = new Float64Array(n);
    // x = P b
    for (let i = 0; i < n; i++) x[pinv[i]] = b[i];
    // Forward: L y = P b (L is unit lower triangular, CSC, diagonal first).
    for (let j = 0; j < n; j++) {
      const xj = x[j];
      if (xj === 0) continue;
      for (let p = lp[j] + 1; p < lp[j + 1]; p++) {
        x[li[p]] -= lx[p] * xj;
      }
    }
    // Backward: U x = y (U is upper triangular, CSC, diagonal stored last).
    for (let j = n - 1; j >= 0; j--) {
      const xj = (x[j] /= ux[up[j + 1] - 1]);
      if (xj === 0) continue;
      for (let p = up[j]; p < up[j + 1] - 1; p++) {
        x[ui[p]] -= ux[p] * xj;
      }
    }
    return x;
  }
}

/**
 * Left-looking (Gilbert-Peierls) sparse LU with row partial pivoting.
 *
 * No fill-reducing preorder: at power-flow scale (n <= ~600, ~4-8 nnz/row)
 * fill without ordering stays small and the O(flops) factorization is far from
 * any latency budget; an AMD/RCM preorder is a measured-need optimization.
 *
 * @throws SingularMatrixError when a pivot column has no usable entry.
 */
export function luFactorize(a: CSRMatrix, options?: LUOptions): SparseLU {
  if (a.rows !== a.cols) {
    throw new Error(`LU requires a square matrix, got ${a.rows}x${a.cols}`);
  }
  const tol = options?.pivotThreshold ?? 1.0;
  if (!(tol > 0 && tol <= 1)) {
    throw new RangeError(`pivotThreshold must be in (0, 1], got ${tol}`);
  }
  const n = a.rows;

  // Column access is the natural orientation for a left-looking LU: build the
  // CSC transpose view of the CSR input (O(nnz)).
  const ap = new Int32Array(n + 1);
  const ai = new Int32Array(a.nnz);
  const av = new Float64Array(a.nnz);
  for (let p = 0; p < a.nnz; p++) ap[a.colIdx[p] + 1]++;
  for (let c = 0; c < n; c++) ap[c + 1] += ap[c];
  {
    const next = ap.slice(0, n);
    for (let r = 0; r < n; r++) {
      for (let p = a.rowPtr[r]; p < a.rowPtr[r + 1]; p++) {
        const q = next[a.colIdx[p]]++;
        ai[q] = r;
        av[q] = a.values[p];
      }
    }
  }

  const lp = new Int32Array(n + 1);
  const up = new Int32Array(n + 1);
  const li: number[] = [];
  const lx: number[] = [];
  const ui: number[] = [];
  const ux: number[] = [];
  const pinv = new Int32Array(n).fill(-1);
  const x = new Float64Array(n);
  const xi = new Int32Array(n); // pattern of x, topological order in [top, n)
  const stack = new Int32Array(n);
  const pstack = new Int32Array(n);
  const mark = new Int32Array(n).fill(-1);

  // Depth-first search over the graph of already-built L columns, pushing the
  // reachable rows into xi in reverse post-order (a topological order).
  const dfs = (start: number, k: number, top: number): number => {
    let head = 0;
    stack[0] = start;
    while (head >= 0) {
      const i = stack[head];
      const jcol = pinv[i];
      if (mark[i] !== k) {
        mark[i] = k;
        pstack[head] = jcol < 0 ? 0 : lp[jcol] + 1; // skip L's unit diagonal
      }
      let descended = false;
      if (jcol >= 0) {
        const end = lp[jcol + 1];
        while (pstack[head] < end) {
          const child = li[pstack[head]++];
          if (mark[child] !== k) {
            stack[++head] = child;
            descended = true;
            break;
          }
        }
      }
      if (!descended) {
        xi[--top] = i;
        head--;
      }
    }
    return top;
  };

  for (let k = 0; k < n; k++) {
    // Sparse triangular solve x = L \ A(:,k): reach, scatter, then eliminate.
    let top = n;
    for (let p = ap[k]; p < ap[k + 1]; p++) {
      if (mark[ai[p]] !== k) top = dfs(ai[p], k, top);
    }
    for (let p = top; p < n; p++) x[xi[p]] = 0;
    for (let p = ap[k]; p < ap[k + 1]; p++) x[ai[p]] = av[p];
    for (let px = top; px < n; px++) {
      const i = xi[px];
      const jcol = pinv[i];
      if (jcol < 0) continue;
      const xj = x[i]; // L's unit diagonal: no divide
      for (let p = lp[jcol] + 1; p < lp[jcol + 1]; p++) {
        x[li[p]] -= lx[p] * xj;
      }
    }
    // Partition the pattern: rows already pivotal feed U(:,k); the rest are
    // pivot candidates for L. Pick the max-magnitude candidate (threshold-
    // preferring the original diagonal row k).
    let ipiv = -1;
    let amax = -1;
    for (let px = top; px < n; px++) {
      const i = xi[px];
      if (pinv[i] < 0) {
        const t = Math.abs(x[i]);
        if (t > amax) {
          amax = t;
          ipiv = i;
        }
      } else {
        ui.push(pinv[i]);
        ux.push(x[i]);
      }
    }
    if (ipiv === -1 || amax <= 0) {
      throw new SingularMatrixError(`matrix is singular: no usable pivot in column ${k}`);
    }
    // Prefer the original diagonal row when it is in this column's pattern
    // (mark guard: x[k] is stale otherwise) and clears the threshold.
    if (pinv[k] < 0 && mark[k] === k && Math.abs(x[k]) >= tol * amax) ipiv = k;
    const pivot = x[ipiv];
    ui.push(k);
    ux.push(pivot);
    pinv[ipiv] = k;
    li.push(ipiv); // becomes row k after the final remap
    lx.push(1);
    for (let px = top; px < n; px++) {
      const i = xi[px];
      if (pinv[i] < 0) {
        li.push(i);
        lx.push(x[i] / pivot);
      }
    }
    lp[k + 1] = li.length;
    up[k + 1] = ui.length;
  }
  // Remap L's row indices from original numbering into pivot order.
  for (let p = 0; p < li.length; p++) li[p] = pinv[li[p]];

  return new SparseLU(
    n,
    lp,
    Int32Array.from(li),
    Float64Array.from(lx),
    up,
    Int32Array.from(ui),
    Float64Array.from(ux),
    pinv,
  );
}

/** Convenience: factorize and solve A x = b in one call. */
export function solve(a: CSRMatrix, b: ArrayLike<number>): Float64Array {
  return luFactorize(a).solve(b);
}
