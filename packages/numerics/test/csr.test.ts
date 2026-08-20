import { describe, expect, it } from "vitest";
import { CSRMatrix } from "../src/index.js";

describe("CSRMatrix.fromTriplets", () => {
  it("reports dimensions and nnz", () => {
    const a = CSRMatrix.fromTriplets(2, 3, [
      [0, 0, 1],
      [0, 2, 2],
      [1, 1, 3],
    ]);
    expect(a.rows).toBe(2);
    expect(a.cols).toBe(3);
    expect(a.nnz).toBe(3);
  });

  it("sums duplicate triplets into one entry", () => {
    const a = CSRMatrix.fromTriplets(2, 2, [
      [0, 0, 1],
      [0, 0, 2],
      [1, 1, 3],
    ]);
    expect(a.nnz).toBe(2);
    expect(a.toDense()).toEqual([
      [3, 0],
      [0, 3],
    ]);
  });

  it("rejects out-of-range indices", () => {
    expect(() => CSRMatrix.fromTriplets(2, 2, [[2, 0, 1]])).toThrow(/row/);
    expect(() => CSRMatrix.fromTriplets(2, 2, [[0, -1, 1]])).toThrow(/col/);
  });

  it("rejects non-finite values", () => {
    expect(() => CSRMatrix.fromTriplets(1, 1, [[0, 0, NaN]])).toThrow(/finite/);
  });
});

describe("CSRMatrix.matvec", () => {
  it("multiplies a rectangular matrix by a vector", () => {
    // [1 0 2]   [1]   [7]
    // [0 3 0] * [2] = [6]
    //           [3]
    const a = CSRMatrix.fromTriplets(2, 3, [
      [0, 0, 1],
      [0, 2, 2],
      [1, 1, 3],
    ]);
    const y = a.matvec(Float64Array.from([1, 2, 3]));
    expect(Array.from(y)).toEqual([7, 6]);
  });

  it("rejects a vector of the wrong length", () => {
    const a = CSRMatrix.fromTriplets(2, 2, [[0, 0, 1]]);
    expect(() => a.matvec(Float64Array.from([1, 2, 3]))).toThrow(/length/);
  });
});
