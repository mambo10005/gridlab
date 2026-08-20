import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Fixture-identity agreement test (W1 review F-D1, concept WA-14).
 *
 * The five MATPOWER case files exist as two physical copies — one consumed
 * by this package's parity suites, one by @gridlab/io's importer tests —
 * standing in for ONE logical fixture set. This test pins the agreement:
 * the copies must stay byte-identical, so an edit to either copy alone
 * (silent drift) goes red here rather than letting the two consumers test
 * against different data.
 */

const FIXTURES = [
  "case14.m",
  "case30.m",
  "case57.m",
  "case118.m",
  "case_ieee30.m",
] as const;

const enginePfDir = fileURLToPath(
  new URL("../fixtures/matpower/", import.meta.url),
);
const ioDir = fileURLToPath(
  new URL("../../io/test/fixtures/matpower/", import.meta.url),
);

const sha256 = (buf: Buffer): string =>
  createHash("sha256").update(buf).digest("hex");

describe("fixture identity: engine-pf and io hold byte-identical MATPOWER copies", () => {
  for (const name of FIXTURES) {
    it(`${name} is byte-identical across both fixture directories`, () => {
      const enginePfCopy = readFileSync(enginePfDir + name);
      const ioCopy = readFileSync(ioDir + name);
      // Hash first for a compact failure message, then buffer equality as
      // the authoritative byte-level assertion.
      expect(sha256(enginePfCopy)).toBe(sha256(ioCopy));
      expect(enginePfCopy.equals(ioCopy)).toBe(true);
    });
  }
});
