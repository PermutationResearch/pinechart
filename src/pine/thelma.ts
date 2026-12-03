// Thelma Finance model targets (thelmafinance.com, the owner's site) as Pine series:
// THELMA:<SYMBOL>.<FIELD>. The public JSON allows any origin, so it is fetched
// directly. Thelma publishes one snapshot per pipeline run and keeps no history.

const MODEL_TARGETS = "https://www.thelmafinance.com/data/model-targets.json";
const SNAPSHOT_MS = 30 * 60_000;
const RETRY_MS = 5 * 60_000;

/** Series a script can request; a bare THELMA:<SYMBOL> is EXPECTED. */
export const THELMA_FIELDS = [
  "EXPECTED", "PROB_RETURN", "COMPANY", "SECTOR", "EVIDENCE", "TARGET_WEIGHT", "DELTA_WEIGHT", "RANK", "VERDICT", "SIZING", "SNAPSHOT_TIME",
] as const;
export type ThelmaField = (typeof THELMA_FIELDS)[number];

export interface ThelmaRow {
  symbol: string;
  rank: number;
  verdict: string;
  sizing_verdict: string;
  model_target_weight: number;
  recommended_delta_weight: number;
  expected_return_pct: number;
  probability_weighted_return_pct: number;
  company_score: number;
  sector_score: number;
  evidence_score: number;
}

export interface ThelmaSnapshot {
  asOf: string;
  /** When the snapshot's values may be used: the end of its as-of day (UTC), so a bar never sees them early. */
  availableAt: number;
  rows: Map<string, ThelmaRow>;
}

/** Thelma lists Alphabet as GOOG; Hyperliquid and most charts use GOOGL. */
const ALIASES: Record<string, string> = { GOOGL: "GOOG", GOOG: "GOOGL" };

export function parseThelma(body: { as_of: string; rows: ThelmaRow[] } | { model_targets: { as_of: string; rows: ThelmaRow[] } }): ThelmaSnapshot {
  const mt = "model_targets" in body ? body.model_targets : body;
  const day = Date.parse(`${mt.as_of}T00:00:00Z`);
  if (!Number.isFinite(day)) throw new Error(`Thelma snapshot has no usable as_of (${mt.as_of})`);
  return { asOf: mt.as_of, availableAt: day + 86_400_000, rows: new Map(mt.rows.map((r) => [r.symbol.toUpperCase(), r])) };
}

export const findRow = (snap: ThelmaSnapshot, symbol: string) => {
  const s = symbol.toUpperCase();
  return snap.rows.get(s) ?? (ALIASES[s] ? snap.rows.get(ALIASES[s]) : undefined);
};

/**
 * Verdicts become numbers: screen verdict study +1 / avoid −1, sizing Add +1 / Trim −1,
 * anything else 0. Weights are in percent. Missing numbers are NaN (na in Pine).
 */
export function thelmaValue(row: ThelmaRow, field: ThelmaField, snap?: ThelmaSnapshot): number {
  const num = (x: unknown) => (x === null || x === undefined || x === "" ? NaN : Number(x));
  switch (field) {
    case "EXPECTED":
      return num(row.expected_return_pct);
    case "PROB_RETURN":
      return num(row.probability_weighted_return_pct);
    case "COMPANY":
      return num(row.company_score);
    case "SECTOR":
      return num(row.sector_score);
    case "EVIDENCE":
      return num(row.evidence_score);
    case "TARGET_WEIGHT":
      return num(row.model_target_weight) * 100;
    case "DELTA_WEIGHT":
      return num(row.recommended_delta_weight) * 100;
    case "RANK":
      return num(row.rank);
    case "VERDICT":
      return { study: 1, avoid: -1 }[String(row.verdict).toLowerCase()] ?? 0;
    case "SIZING":
      return { add: 1, trim: -1 }[String(row.sizing_verdict).toLowerCase()] ?? 0;
    case "SNAPSHOT_TIME":
      return snap ? snap.availableAt : NaN;
  }
}

let snapshot: { at: number; data: Promise<ThelmaSnapshot> } | undefined;
let lastGood: ThelmaSnapshot | undefined;

/** The current snapshot, refetched every 30 minutes; on failure the last good one, retried after 5. */
export function thelmaSnapshot(getJson: <T>(url: string) => Promise<T>): Promise<ThelmaSnapshot> {
  if (snapshot && performance.now() - snapshot.at < SNAPSHOT_MS) return snapshot.data;
  const data = getJson<Parameters<typeof parseThelma>[0]>(MODEL_TARGETS)
    .then((body) => (lastGood = parseThelma(body)))
    .catch((e) => {
      const retry = lastGood ? Promise.resolve(lastGood) : Promise.reject(e);
      retry.catch(() => {}); // observed by later callers; not an unhandled rejection
      snapshot = { at: performance.now() - SNAPSHOT_MS + RETRY_MS, data: retry };
      if (lastGood) return lastGood;
      throw e;
    });
  snapshot = { at: performance.now(), data };
  return data;
}
