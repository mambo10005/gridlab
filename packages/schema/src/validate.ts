import type { Branch, Bus, Case } from "./types.js";

export type ErrorCode =
  | "NO_SLACK"
  | "MULTIPLE_SLACK"
  | "DISCONNECTED_BUS"
  | "DANGLING_REF"
  | "DUPLICATE_ID"
  | "BAD_PER_UNIT";

export interface NamedError {
  code: ErrorCode;
  message: string;
}

export type ValidationResult = { ok: true } | { ok: false; errors: NamedError[] };

/**
 * Validates the semantic invariants of a Case v1 (W1-R3 / AC-2):
 * exactly one slack bus; graph connected over in-service branches; all
 * references resolve; ids unique per collection; baseMVA > 0, baseKV > 0.
 *
 * Collects every violation rather than stopping at the first. This function
 * is the single source of truth for case validity — there is no separate
 * JSON-Schema document.
 */
export function validate(caseData: Case): ValidationResult {
  const errors: NamedError[] = [];

  checkUniqueIds(caseData, errors);
  checkPerUnitBases(caseData, errors);
  const busIds = new Set(caseData.buses.map((b) => b.id));
  checkReferences(caseData, busIds, errors);
  checkSlack(caseData.buses, errors);
  checkConnectivity(caseData.buses, caseData.branches, busIds, errors);

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function checkUniqueIds(caseData: Case, errors: NamedError[]): void {
  const collections: Array<[string, Array<{ id: string }>]> = [
    ["buses", caseData.buses],
    ["branches", caseData.branches],
    ["generators", caseData.generators],
    ["loads", caseData.loads],
    ["shunts", caseData.shunts],
    ["storage", caseData.storage],
    ["zones", caseData.zones],
  ];
  for (const [name, items] of collections) {
    const seen = new Set<string>();
    for (const item of items) {
      if (seen.has(item.id)) {
        errors.push({
          code: "DUPLICATE_ID",
          message: `duplicate id "${item.id}" in ${name}`,
        });
      }
      seen.add(item.id);
    }
  }
}

function checkPerUnitBases(caseData: Case, errors: NamedError[]): void {
  if (!(caseData.baseMVA > 0)) {
    errors.push({
      code: "BAD_PER_UNIT",
      message: `baseMVA must be > 0, got ${caseData.baseMVA}`,
    });
  }
  for (const bus of caseData.buses) {
    if (!(bus.baseKV > 0)) {
      errors.push({
        code: "BAD_PER_UNIT",
        message: `bus "${bus.id}": baseKV must be > 0, got ${bus.baseKV}`,
      });
    }
  }
}

function checkReferences(caseData: Case, busIds: Set<string>, errors: NamedError[]): void {
  const zoneIds = new Set(caseData.zones.map((z) => z.id));
  const dangling = (kind: string, id: string, field: string, ref: string): NamedError => ({
    code: "DANGLING_REF",
    message: `${kind} "${id}": ${field} references missing "${ref}"`,
  });

  for (const bus of caseData.buses) {
    if (bus.zone !== undefined && !zoneIds.has(bus.zone)) {
      errors.push(dangling("bus", bus.id, "zone", bus.zone));
    }
  }
  for (const branch of caseData.branches) {
    if (!busIds.has(branch.from)) errors.push(dangling("branch", branch.id, "from", branch.from));
    if (!busIds.has(branch.to)) errors.push(dangling("branch", branch.id, "to", branch.to));
  }
  for (const gen of caseData.generators) {
    if (!busIds.has(gen.bus)) errors.push(dangling("generator", gen.id, "bus", gen.bus));
  }
  for (const load of caseData.loads) {
    if (!busIds.has(load.bus)) errors.push(dangling("load", load.id, "bus", load.bus));
  }
  for (const shunt of caseData.shunts) {
    if (!busIds.has(shunt.bus)) errors.push(dangling("shunt", shunt.id, "bus", shunt.bus));
  }
  for (const store of caseData.storage) {
    if (!busIds.has(store.bus)) errors.push(dangling("storage", store.id, "bus", store.bus));
  }
}

function checkSlack(buses: Bus[], errors: NamedError[]): void {
  const slacks = buses.filter((b) => b.type === "slack");
  if (slacks.length === 0) {
    errors.push({ code: "NO_SLACK", message: "no slack bus defined" });
  } else if (slacks.length > 1) {
    const ids = slacks.map((b) => `"${b.id}"`).join(", ");
    errors.push({
      code: "MULTIPLE_SLACK",
      message: `expected exactly one slack bus, found ${slacks.length}: ${ids}`,
    });
  }
}

function checkConnectivity(
  buses: Bus[],
  branches: Branch[],
  busIds: Set<string>,
  errors: NamedError[],
): void {
  if (buses.length === 0) return;

  const adjacency = new Map<string, string[]>();
  const addEdge = (a: string, b: string): void => {
    const list = adjacency.get(a);
    if (list === undefined) {
      adjacency.set(a, [b]);
    } else {
      list.push(b);
    }
  };
  for (const branch of branches) {
    if (branch.status !== 1) continue;
    if (!busIds.has(branch.from) || !busIds.has(branch.to)) continue;
    addEdge(branch.from, branch.to);
    addEdge(branch.to, branch.from);
  }

  // Start from the slack bus when present so its component is the reference.
  const start = buses.find((b) => b.type === "slack") ?? buses[0];
  if (start === undefined) return;
  const reached = new Set<string>([start.id]);
  const queue = [start.id];
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) break;
    for (const next of adjacency.get(current) ?? []) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }

  for (const bus of buses) {
    if (!reached.has(bus.id)) {
      errors.push({
        code: "DISCONNECTED_BUS",
        message: `bus "${bus.id}" is not connected to bus "${start.id}" over in-service branches`,
      });
    }
  }
}
