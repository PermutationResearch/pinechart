import type { IPineInput } from "pinets";
import type { Candle } from "../core";
import type { IndicatorResult } from "../indicator";

/** `series` names one chart's bars; every chart runs its own copy of each indicator. */
export type WorkerIn =
  | { type: "reset"; series: string; gen: number; symbol: string; interval: number; bars: Candle[] }
  | { type: "bar"; series: string; bar: Candle }
  | { type: "drop"; series: string }
  | { type: "run"; key: string; series: string; gen: number; code: string; inputs: Record<string, unknown> };

export type WorkerOut =
  | { type: "result"; key: string; series: string; gen: number; result: IndicatorResult; inputs: IPineInput[]; ms: number; dataMs: number }
  | { type: "error"; key: string; series: string; gen: number; error: string };
