import type { Branch, Bus, BusType, Case, Generator, Load, Shunt, Status, Zone } from "@gridlab/schema";
import { SCHEMA_VERSION } from "@gridlab/schema";

/**
 * Substitute for BASE_KV <= 0. The CDF-derived MATPOWER files (case14,
 * case57) carry 0 meaning "unknown"; Case v1 requires baseKV > 0, and no
 * per-unit quantity in these files depends on it. Recorded in the W1
 * Assumptions ledger.
 */
export const DEFAULT_BASE_KV = 1;

export type ImportErrorCode =
  | "MISSING_BASE_MVA"
  | "MISSING_SECTION"
  | "UNTERMINATED_MATRIX"
  | "BAD_NUMBER"
  | "BAD_ROW"
  | "BAD_BUS_TYPE";

/** Named failure for malformed .m input (AC-6): stable code, never a crash. */
export class ImportError extends Error {
  readonly code: ImportErrorCode;

  constructor(code: ImportErrorCode, message: string) {
    super(message);
    this.name = "ImportError";
    this.code = code;
  }
}

// MATPOWER case format v2 column indices (0-based), per caseformat.m.
const BUS_I = 0, BUS_TYPE = 1, PD = 2, QD = 3, GS = 4, BS = 5, BASE_KV = 9, BUS_ZONE = 10;
const GEN_BUS = 0, PG = 1, QG = 2, QMAX = 3, QMIN = 4, VG = 5, GEN_STATUS = 7, PMAX = 8, PMIN = 9;
const F_BUS = 0, T_BUS = 1, BR_R = 2, BR_X = 3, BR_B = 4, RATE_A = 5, TAP = 8, SHIFT = 9, BR_STATUS = 10;

const BUS_COLS = 13;
const GEN_COLS = 10; // through PMIN; trailing OPF columns are optional here
const BRANCH_COLS = 11; // through BR_STATUS; angmin/angmax optional here

/**
 * Imports a MATPOWER .m case file (format version 2) into a Case v1
 * (W1-R6 / AC-6). Both in-service and out-of-service elements are imported
 * with their status; storage does not exist in the format and comes back
 * empty.
 */
export function importMatpower(source: string): Case {
  const text = stripComments(source);

  const baseMVA = parseBaseMVA(text);
  const busRows = parseMatrix(text, "bus", BUS_COLS);
  const genRows = parseMatrix(text, "gen", GEN_COLS);
  const branchRows = parseMatrix(text, "branch", BRANCH_COLS);

  const buses: Bus[] = [];
  const loads: Load[] = [];
  const shunts: Shunt[] = [];
  const zoneIds = new Set<string>();
  for (const row of busRows) {
    const id = formatId(row[BUS_I] as number);
    const zone = formatId(row[BUS_ZONE] as number);
    zoneIds.add(zone);
    const baseKV = (row[BASE_KV] as number) > 0 ? (row[BASE_KV] as number) : DEFAULT_BASE_KV;
    buses.push({ id, baseKV, type: busType(row[BUS_TYPE] as number, id), zone });

    const pMW = row[PD] as number;
    const qMVAr = row[QD] as number;
    if (pMW !== 0 || qMVAr !== 0) {
      loads.push({ id: `load-${id}`, bus: id, pMW, qMVAr });
    }

    // Fixed bus shunt (GS/BS, MW/MVAr at V = 1.0 pu) — WA-10.
    const gsMW = row[GS] as number;
    const bsMVAr = row[BS] as number;
    if (gsMW !== 0 || bsMVAr !== 0) {
      shunts.push({ id: `shunt-${id}`, bus: id, gsMW, bsMVAr });
    }
  }

  const generators: Generator[] = genRows.map((row, i) => ({
    id: `gen-${i + 1}`,
    bus: formatId(row[GEN_BUS] as number),
    pMW: row[PG] as number,
    qMVAr: row[QG] as number,
    pMinMW: row[PMIN] as number,
    pMaxMW: row[PMAX] as number,
    qMinMVAr: row[QMIN] as number,
    qMaxMVAr: row[QMAX] as number,
    vSetpointPu: row[VG] as number,
    status: inService(row[GEN_STATUS] as number),
  }));

  const branches: Branch[] = branchRows.map((row, i) => {
    const branch: Branch = {
      id: `branch-${i + 1}`,
      from: formatId(row[F_BUS] as number),
      to: formatId(row[T_BUS] as number),
      r: row[BR_R] as number,
      x: row[BR_X] as number,
      b: row[BR_B] as number,
      status: inService(row[BR_STATUS] as number),
    };
    if ((row[RATE_A] as number) > 0) branch.ratingMVA = row[RATE_A] as number;
    if ((row[TAP] as number) !== 0) branch.tapRatio = row[TAP] as number;
    if ((row[SHIFT] as number) !== 0) branch.phaseShiftDeg = row[SHIFT] as number;
    return branch;
  });

  const zones: Zone[] = [...zoneIds].map((id) => ({ id, name: `Zone ${id}` }));

  return { schemaVersion: SCHEMA_VERSION, baseMVA, buses, branches, generators, loads, shunts, storage: [], zones };
}

function stripComments(source: string): string {
  return source.replace(/%[^\n]*/g, "");
}

function parseBaseMVA(text: string): number {
  const match = /mpc\.baseMVA\s*=\s*([^;\n]+);/.exec(text);
  if (match === null) {
    throw new ImportError("MISSING_BASE_MVA", "mpc.baseMVA not found");
  }
  const value = parseNumber(match[1] as string, "baseMVA");
  return value;
}

function parseMatrix(text: string, name: string, minCols: number): number[][] {
  const open = new RegExp(`mpc\\.${name}\\s*=\\s*\\[`).exec(text);
  if (open === null) {
    throw new ImportError("MISSING_SECTION", `mpc.${name} matrix not found`);
  }
  const start = open.index + open[0].length;
  const end = text.indexOf("]", start);
  if (end === -1) {
    throw new ImportError("UNTERMINATED_MATRIX", `mpc.${name} matrix is never closed (truncated file?)`);
  }

  const rows: number[][] = [];
  for (const rawRow of text.slice(start, end).split(";")) {
    const tokens = rawRow.trim().split(/\s+/).filter((t) => t.length > 0);
    if (tokens.length === 0) continue;
    if (tokens.length < minCols) {
      throw new ImportError(
        "BAD_ROW",
        `mpc.${name} row ${rows.length + 1}: expected at least ${minCols} columns, got ${tokens.length}`,
      );
    }
    rows.push(tokens.map((t, col) => parseNumber(t, `${name} row ${rows.length + 1}, column ${col + 1}`)));
  }
  return rows;
}

function parseNumber(token: string, where: string): number {
  const value = Number(token.trim());
  if (!Number.isFinite(value)) {
    throw new ImportError("BAD_NUMBER", `${where}: "${token.trim()}" is not a finite number`);
  }
  return value;
}

function busType(code: number, busId: string): BusType {
  switch (code) {
    case 3:
      return "slack";
    case 2:
      return "pv";
    case 1:
      return "pq";
    default:
      throw new ImportError("BAD_BUS_TYPE", `bus "${busId}": unsupported bus type ${code}`);
  }
}

/** MATPOWER convention: status > 0 means in service. */
function inService(status: number): Status {
  return status > 0 ? 1 : 0;
}

/** Bus/zone ids are integers in the .m format; Case v1 ids are strings. */
function formatId(value: number): string {
  return String(value);
}
