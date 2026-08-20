# gridlab

A free, browser-based workbench for power system analysis and electricity market simulation.

- Power flow (AC Newton-Raphson / DC), DC-OPF, N-1 contingency analysis on networks up to ~300 buses
- Market lab: nodal LMP clearing, zonal + redispatch, multi-period with storage/ramping, agent-based bidding
- Free in both senses: open-source stack end to end, and zero-cost to run — all core compute happens in your browser (WASM in Web Workers); the site is static hosting

Architecture and governing decisions live in the project SDLC record (untracked `.bionic/docs/`): epic spec, wave plan, and ADRs 001-004.
