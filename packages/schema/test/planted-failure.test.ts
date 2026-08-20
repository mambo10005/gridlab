import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validate, type Case } from "../src/index.js";

/**
 * PLANTED FAILURE — AC-1 instrument (W1 slice S9). This test is DELIBERATELY
 * WRONG: it asserts that the known-valid fixture fails validation, which is
 * false by construction (validate.test.ts proves the same fixture passes).
 * Its only purpose is to prove the CI pipeline turns red when a suite fails.
 * REVERT THIS COMMIT immediately after the red CI run is observed and linked
 * as AC-1 evidence; it must never remain on the branch.
 */

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const validFixture = JSON.parse(
  readFileSync(join(fixturesDir, "valid-small.json"), "utf8"),
) as Case;

describe("planted failure — AC-1 CI red-run instrument", () => {
  it("deliberately asserts the valid fixture is invalid (MUST FAIL)", () => {
    expect(validate(validFixture).ok).toBe(false);
  });
});
