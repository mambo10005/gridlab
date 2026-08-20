import { defineConfig } from "vite";

// Browser parity harness (S8, AC-4/AC-5): bundles the BUILT engine packages
// (workspace deps resolve via their package "main" -> dist/, produced by tsc)
// plus the five verbatim MATPOWER fixtures imported as ?raw strings from the
// single fixture directory owned by packages/engine-pf (W1 design: one copy,
// two runners, byte-identical files).
export default defineConfig({
  build: {
    // Deterministic single-page output; no minify so bundle mishaps stay legible.
    minify: false,
    target: "es2022",
  },
  preview: {
    port: 4173,
    strictPort: true,
  },
});
