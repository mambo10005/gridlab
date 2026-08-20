export {
  solveAcPf,
  DEFAULT_TOLERANCE,
  DEFAULT_MAX_ITERATIONS,
  DEFAULT_MAX_QLIMIT_ROUNDS,
  type AcPfResult,
  type AcQLimitInfo,
} from "./solveAcPf.js";

export { solveDcPf } from "./solveDcPf.js";

// Shared AC-4/AC-5 parity-check logic — consumed by the Node test suite and
// the S8 browser harness (one implementation, two runtimes).
export * as parity from "./parity.js";

export const packageName = "@gridlab/engine-pf";
