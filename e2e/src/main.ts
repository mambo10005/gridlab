/**
 * S8 browser parity harness (AC-4 / AC-5 discharge).
 *
 * Everything below runs inside the real Chromium that Playwright launches,
 * against the BUILT engine bundle: the workspace deps resolve through each
 * package's "main" to dist/ (tsc output), and vite bundles that. The parity
 * checks are the SAME code the Node suite runs — the shared verdict runners
 * in @gridlab/engine-pf's parity module — so a divergence between runtimes
 * (typed arrays, numerics, bundling) cannot hide.
 *
 * Fixtures: imported as ?raw strings from the single fixture directory owned
 * by packages/engine-pf (W1 design: one copy, two runners, byte-identical).
 */
import { parity, solveAcPf } from "@gridlab/engine-pf";
import { importMatpower } from "@gridlab/io";

import case14 from "../../packages/engine-pf/fixtures/matpower/case14.m?raw";
import case30 from "../../packages/engine-pf/fixtures/matpower/case30.m?raw";
import case_ieee30 from "../../packages/engine-pf/fixtures/matpower/case_ieee30.m?raw";
import case57 from "../../packages/engine-pf/fixtures/matpower/case57.m?raw";
import case118 from "../../packages/engine-pf/fixtures/matpower/case118.m?raw";

const sources: Record<string, string> = { case14, case30, case_ieee30, case57, case118 };

/** AC-4 column-parity cases; case30's designed role is convergence + self-consistency. */
const AC_PARITY_CASES = ["case14", "case_ieee30", "case57", "case118"] as const;
const ALL_FIXTURES = ["case14", "case30", "case_ieee30", "case57", "case118"] as const;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function run(): Promise<Record<string, unknown>> {
  const g = globalThis as Record<string, unknown>;
  const runtime = {
    userAgent: navigator.userAgent,
    hasProcess: typeof g["process"] !== "undefined",
    hasRequire: typeof g["require"] !== "undefined",
    hasNodeBuffer: typeof g["Buffer"] !== "undefined",
  };

  const fixtures: Record<string, { bytes: number; sha256: string }> = {};
  for (const name of ALL_FIXTURES) {
    fixtures[name] = { bytes: sources[name]!.length, sha256: await sha256Hex(sources[name]!) };
  }

  const cases = new Map(ALL_FIXTURES.map((name) => [name, importMatpower(sources[name]!)] as const));

  // (a) AC-4: column parity, Q-limit enforcement ON, 5-MVA gate + bands.
  const acParity = AC_PARITY_CASES.map((name) =>
    parity.checkAcParity(name, sources[name]!, cases.get(name)!),
  );

  // case30's designed role (flat stored columns): convergence.
  const case30Result = solveAcPf(cases.get("case30")!);
  const case30Verdict = { converged: case30Result.converged, iterations: case30Result.iterations };

  // (c) Dense self-consistency of the engine's own solutions, 1e-6 pu.
  const selfConsistency = ALL_FIXTURES.flatMap((name) =>
    [false, true].map((enforceQLimits) =>
      parity.checkAcSelfConsistency(name, cases.get(name)!, enforceQLimits),
    ),
  );

  // (b) AC-5: DC engine vs in-page dense verification, 1e-10.
  const dcDense = ALL_FIXTURES.map((name) => parity.checkDcDense(name, cases.get(name)!));

  return { runtime, fixtures, acParity, case30: case30Verdict, selfConsistency, dcDense };
}

const out = document.getElementById("out")!;
run()
  .then((payload) => {
    (window as unknown as { __PARITY__: unknown }).__PARITY__ = payload;
    out.textContent = JSON.stringify(payload, null, 2);
  })
  .catch((err: unknown) => {
    const payload = { error: String(err) };
    (window as unknown as { __PARITY__: unknown }).__PARITY__ = payload;
    out.textContent = JSON.stringify(payload, null, 2);
  });
