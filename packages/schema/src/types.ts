/**
 * Case schema v1 — full physical network model (W1-R3).
 *
 * Market inputs (bids/offers, periods, strategies) are excluded: they live on
 * Scenario (packages/engine-mkt, wave W5). Generator cost fields are reserved
 * for W2 and intentionally NOT defined here. Storage and zones are
 * schema-present but engine-ignored until W6/W7 — validation covers them, no
 * W1 solver reads them.
 */

export const SCHEMA_VERSION = 1 as const;

export type BusType = "slack" | "pv" | "pq";

/** In-service flag, MATPOWER convention: 1 = in service, 0 = out of service. */
export type Status = 0 | 1;

export interface Geo {
  lat: number;
  lon: number;
}

export interface Bus {
  id: string;
  /** Base voltage in kV; must be > 0. */
  baseKV: number;
  type: BusType;
  geo?: Geo;
  /** Optional reference to a Zone id. */
  zone?: string;
}

export interface Branch {
  id: string;
  /** Bus id of the from-side terminal. */
  from: string;
  /** Bus id of the to-side terminal. */
  to: string;
  /** Series resistance, per-unit on system base. */
  r: number;
  /** Series reactance, per-unit on system base. */
  x: number;
  /** Total line charging susceptance, per-unit. */
  b: number;
  ratingMVA?: number;
  /** Off-nominal tap ratio; absent means 1 (nominal). */
  tapRatio?: number;
  /** Phase shift in degrees; absent means 0. */
  phaseShiftDeg?: number;
  status: Status;
}

export interface Generator {
  id: string;
  /** Bus id of the connection point. */
  bus: string;
  pMW: number;
  qMVAr: number;
  pMinMW: number;
  pMaxMW: number;
  qMinMVAr: number;
  qMaxMVAr: number;
  vSetpointPu: number;
  status: Status;
  // Cost fields reserved for W2 — deliberately not defined in v1.
}

/**
 * Fixed bus shunt (MATPOWER GS/BS): power consumed/injected at V = 1.0 pu.
 * Positive gsMW consumes active power; positive bsMVAr injects reactive power.
 */
export interface Shunt {
  id: string;
  /** Bus id of the connection point. */
  bus: string;
  /** Active power consumed at V = 1.0 pu, MW. */
  gsMW: number;
  /** Reactive power injected at V = 1.0 pu, MVAr. */
  bsMVAr: number;
}

export interface Load {
  id: string;
  /** Bus id of the connection point. */
  bus: string;
  pMW: number;
  qMVAr: number;
}

export interface Storage {
  id: string;
  /** Bus id of the connection point. */
  bus: string;
  energyCapacityMWh: number;
  powerCapacityMW: number;
  chargeEfficiency: number;
  dischargeEfficiency: number;
  /** Initial state of charge, fraction of energyCapacityMWh in [0, 1]. */
  socInitial: number;
}

export interface Zone {
  id: string;
  name: string;
}

export interface Case {
  schemaVersion: typeof SCHEMA_VERSION;
  /** System MVA base; must be > 0. */
  baseMVA: number;
  buses: Bus[];
  branches: Branch[];
  generators: Generator[];
  loads: Load[];
  shunts: Shunt[];
  storage: Storage[];
  zones: Zone[];
}
