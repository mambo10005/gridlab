import { defineConfig, devices } from "@playwright/test";

/**
 * S8 browser stage (AC-4/AC-5): serves the vite-built page (the BUILT engine
 * bundle) over `vite preview` and runs the parity spec in a real Chromium.
 * `vite build` runs first via the webServer command so the spec can never
 * accidentally test a stale bundle.
 */
export default defineConfig({
  testDir: "./tests",
  timeout: 120_000,
  // Parity is deterministic; a retry would only blur evidence.
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:4173",
  },
  webServer: {
    command: "pnpm exec vite build && pnpm exec vite preview --port 4173 --strictPort",
    url: "http://localhost:4173",
    reuseExistingServer: false,
    timeout: 120_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
