import { expect, test } from "@playwright/test";

/**
 * AC-4 / AC-5 browser discharge: the SAME parity checks that pass in Node
 * (packages/engine-pf/test, via the shared src/parity.ts verdict runners)
 * must pass on the BUILT engine bundle in a real Chromium. The page computes
 * everything in-browser and exposes a JSON verdict object on
 * window.__PARITY__; this spec only reads and asserts it — plus proof that
 * the runtime really is a browser and not Node/jsdom.
 */

interface ParityPayload {
  runtime: {
    userAgent: string;
    hasProcess: boolean;
    hasRequire: boolean;
    hasNodeBuffer: boolean;
  };
  fixtures: Record<string, { bytes: number; sha256: string }>;
  acParity: Array<{
    name: string;
    pass: boolean;
    converged: boolean;
    flatReference: boolean;
    gateOverflow: boolean;
    maxVmErrPu: number;
    maxVaErrDeg: number;
    vmTolPu: number;
    vaTolDeg: number;
    iterations: number;
    qLimitRounds: number;
    qLimitedBuses: string[];
    gateExclusions: Array<{ bus: string; worstMVA: number }>;
  }>;
  case30: { converged: boolean; iterations: number };
  selfConsistency: Array<{
    name: string;
    enforceQLimits: boolean;
    converged: boolean;
    tolPu: number;
    violations: unknown[];
    pass: boolean;
  }>;
  dcDense: Array<{
    name: string;
    pass: boolean;
    maxAngleErrDeg: number;
    maxFlowErrMW: number;
    tol: number;
  }>;
  error?: string;
}

const AC_PARITY_CASES = ["case14", "case_ieee30", "case57", "case118"];
const ALL_FIXTURES = ["case14", "case30", "case_ieee30", "case57", "case118"];

test("built engine bundle passes AC-4/AC-5 parity in real Chromium", async ({ page, browser }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto("/");
  await page.waitForFunction(() => "__PARITY__" in window, undefined, { timeout: 30_000 });
  const payload = (await page.evaluate(() => (window as never as { __PARITY__: unknown }).__PARITY__)) as ParityPayload;

  // Evidence for the report: the browser's own verdict JSON, verbatim.
  console.log(`chromium version: ${browser.version()}`);
  console.log("browser parity payload:");
  console.log(JSON.stringify(payload, null, 2));

  expect(pageErrors, "uncaught page errors").toEqual([]);
  expect(payload.error, "harness-level error").toBeUndefined();

  // The runtime really was a browser on the built bundle — not Node, not jsdom:
  // the page reports the UA of the exact Chromium build Playwright launched.
  expect(payload.runtime.userAgent).toContain(`Chrome/${browser.version()}`);
  expect(payload.runtime.hasProcess, "Node `process` leaked into the page").toBe(false);
  expect(payload.runtime.hasRequire, "`require` leaked into the page").toBe(false);
  expect(payload.runtime.hasNodeBuffer, "Node `Buffer` leaked into the page").toBe(false);
  // Independent of the page's own report: evaluate in the live page context.
  expect(
    await page.evaluate(() => typeof (globalThis as never as Record<string, unknown>)["process"]),
  ).toBe("undefined");

  // All five fixtures made it into the bundle with real content.
  expect(Object.keys(payload.fixtures).sort()).toEqual([...ALL_FIXTURES].sort());
  for (const [name, f] of Object.entries(payload.fixtures)) {
    expect(f.bytes, `${name} fixture bytes`).toBeGreaterThan(1000);
  }

  // AC-4: column parity, enforcement ON, gate + bands — every case green.
  expect(payload.acParity.map((v) => v.name)).toEqual(AC_PARITY_CASES);
  for (const v of payload.acParity) {
    expect(v.flatReference, `${v.name}: flat reference`).toBe(false);
    expect(v.converged, `${v.name}: converged`).toBe(true);
    expect(v.gateOverflow, `${v.name}: gate overflow`).toBe(false);
    expect(v.maxVmErrPu, `${v.name}: max |VM| err (pu)`).toBeLessThanOrEqual(v.vmTolPu);
    expect(v.maxVaErrDeg, `${v.name}: max |VA| err (deg)`).toBeLessThanOrEqual(v.vaTolDeg);
    expect(v.pass, `${v.name}: verdict`).toBe(true);
  }

  // case30's designed role: convergence (+ self-consistency below).
  expect(payload.case30.converged).toBe(true);
  expect(payload.case30.iterations).toBeLessThanOrEqual(20);

  // Dense self-consistency at 1e-6 pu, both enforcement modes, all fixtures.
  expect(payload.selfConsistency).toHaveLength(ALL_FIXTURES.length * 2);
  for (const v of payload.selfConsistency) {
    expect(v.tolPu).toBe(1e-6);
    expect(v.pass, `${v.name} enforceQLimits=${v.enforceQLimits}: self-consistency`).toBe(true);
  }

  // AC-5: DC engine vs in-page dense verification at 1e-10, all fixtures.
  expect(payload.dcDense.map((v) => v.name)).toEqual(ALL_FIXTURES);
  for (const v of payload.dcDense) {
    expect(v.tol).toBe(1e-10);
    expect(v.maxAngleErrDeg, `${v.name}: DC angle err`).toBeLessThan(v.tol);
    expect(v.maxFlowErrMW, `${v.name}: DC flow err`).toBeLessThan(v.tol);
    expect(v.pass, `${v.name}: DC verdict`).toBe(true);
  }
});
