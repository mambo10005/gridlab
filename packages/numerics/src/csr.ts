/** One coordinate-form entry: [row, col, value]. */
export type Triplet = readonly [row: number, col: number, value: number];

/**
 * Compressed sparse row matrix backed by typed arrays.
 *
 * Immutable after construction; build via {@link CSRMatrix.fromTriplets}.
 */
export class CSRMatrix {
  readonly rows: number;
  readonly cols: number;
  /** Row start offsets into colIdx/values; length rows+1. */
  readonly rowPtr: Int32Array;
  /** Column index of each stored entry, sorted within each row. */
  readonly colIdx: Int32Array;
  /** Value of each stored entry. */
  readonly values: Float64Array;

  private constructor(
    rows: number,
    cols: number,
    rowPtr: Int32Array,
    colIdx: Int32Array,
    values: Float64Array,
  ) {
    this.rows = rows;
    this.cols = cols;
    this.rowPtr = rowPtr;
    this.colIdx = colIdx;
    this.values = values;
  }

  /** Number of stored entries (after duplicate summing). */
  get nnz(): number {
    return this.values.length;
  }

  /**
   * Build from coordinate triplets. Duplicate (row, col) entries are summed.
   */
  static fromTriplets(rows: number, cols: number, triplets: readonly Triplet[]): CSRMatrix {
    if (!Number.isInteger(rows) || rows < 0 || !Number.isInteger(cols) || cols < 0) {
      throw new RangeError(`matrix dimensions must be non-negative integers, got ${rows}x${cols}`);
    }
    for (const [r, c, v] of triplets) {
      if (!Number.isInteger(r) || r < 0 || r >= rows) {
        throw new RangeError(`row index ${r} out of range [0, ${rows})`);
      }
      if (!Number.isInteger(c) || c < 0 || c >= cols) {
        throw new RangeError(`col index ${c} out of range [0, ${cols})`);
      }
      if (!Number.isFinite(v)) {
        throw new RangeError(`value at (${r}, ${c}) must be finite, got ${v}`);
      }
    }
    // Sort triplet order by (row, col), then compress duplicates in one pass.
    const order = Array.from(triplets.keys()).sort((p, q) => {
      const [rp, cp] = triplets[p];
      const [rq, cq] = triplets[q];
      return rp - rq || cp - cq;
    });
    const rowPtr = new Int32Array(rows + 1);
    const colIdx: number[] = [];
    const values: number[] = [];
    let prevRow = -1;
    let prevCol = -1;
    for (const t of order) {
      const [r, c, v] = triplets[t];
      if (r === prevRow && c === prevCol) {
        values[values.length - 1] += v;
      } else {
        colIdx.push(c);
        values.push(v);
        rowPtr[r + 1]++;
        prevRow = r;
        prevCol = c;
      }
    }
    for (let r = 0; r < rows; r++) rowPtr[r + 1] += rowPtr[r];
    return new CSRMatrix(rows, cols, rowPtr, Int32Array.from(colIdx), Float64Array.from(values));
  }

  /** y = A x. Writes into `out` when given, else allocates. */
  matvec(x: ArrayLike<number>, out?: Float64Array): Float64Array {
    if (x.length !== this.cols) {
      throw new RangeError(`vector length ${x.length} does not match matrix cols ${this.cols}`);
    }
    const y = out ?? new Float64Array(this.rows);
    const { rowPtr, colIdx, values } = this;
    for (let r = 0; r < this.rows; r++) {
      let sum = 0;
      for (let p = rowPtr[r]; p < rowPtr[r + 1]; p++) {
        sum += values[p] * x[colIdx[p]];
      }
      y[r] = sum;
    }
    return y;
  }

  /** Dense copy, mainly for tests and debugging on small matrices. */
  toDense(): number[][] {
    const dense: number[][] = [];
    for (let r = 0; r < this.rows; r++) {
      const row = new Array<number>(this.cols).fill(0);
      for (let p = this.rowPtr[r]; p < this.rowPtr[r + 1]; p++) {
        row[this.colIdx[p]] = this.values[p];
      }
      dense.push(row);
    }
    return dense;
  }
}
