// The daily Combined Forecast for every watchlist ticker: the signal and the
// long-only, volatility-sized position the library script computes on daily
// bars (the strategy backtested in claudedocs/2026-10-30-indicator-ranking.md).
// Values are read at the last CLOSED daily bar, the one that strategy acts on,
// so they change once a day. Each ticker's run is a Pine series of its own,
// all pinned to one worker (one indicator key) so charts keep the others;
// results are cached per daily close, so a reload shows them at once.

import type { Candle } from "./core";
import type { IndicatorResult } from "./indicator";
import { isHyperliquid } from "./symbols";

const BINANCE = "https://data-api.binance.vision/api/v3/klines";
const HYPERLIQUID = "https://api.hyperliquid.xyz/info";
const DAY = 86_400;
/** Daily bars fetched per ticker. */
const BARS = 1000;
/** The script holds no position for its first 500 bars (it reports 0 meanwhile). */
const WARMUP = 500;
// v2: warm-up positions read as "none yet" instead of 0.
const CACHE = "pinechart.dailywatch.v2";
/** The engine's indicator key for these runs: one key pins them to one worker. */
export const WATCH_KEY = "daily-forecast-watch";
export const WATCH_PREFIX = "watch:";
const FORECAST = "Combined Forecast";
const POSITION_X20 = "Position ×20 (vol-sized)";

export interface DailyForecast {
  /** -20..20 at the last closed daily bar. */
  forecast: number;
  /** Share of capital, 0..1; NaN while the script is still in its 500-bar warm-up. */
  position: number;
  /** Open time (s) of the daily bar the values belong to. */
  asOf: number;
}

/** The value at the last closed bar: the newest bar is still open. */
export function closedValue(points: { time: number; value: number }[]): { time: number; value: number } | undefined {
  return points.length >= 2 ? points[points.length - 2] : undefined;
}

/** Forecast and position from a run's plots. */
export function readForecast(r: Pick<IndicatorResult, "plots">): DailyForecast | undefined {
  const f = closedValue(r.plots.find((p) => p.title === FORECAST)?.points ?? []);
  if (!f) return undefined;
  const p = closedValue(r.plots.find((p) => p.title === POSITION_X20)?.points ?? []);
  return { forecast: f.value, position: p && Number.isFinite(p.value) ? p.value / 20 : NaN, asOf: f.time };
}

/** Open time (s) of the last closed UTC day. */
export const lastClosedDay = (nowMs = Date.now()) => Math.floor(nowMs / 1000 / DAY) * DAY - DAY;

/** Exchange names for the intervals the watch runs use. */
const NAMES: Record<number, string> = { 900: "15m", 3600: "1h", 14400: "4h", [DAY]: "1d" };

/** The newest `count` bars of `interval` (15m, 1h, 4h or 1D), the last one still open. */
export async function fetchBars(symbol: string, interval: number, count: number): Promise<Candle[]> {
  const name = NAMES[interval];
  if (!name) throw new Error(`no ${interval}s bars`);
  if (isHyperliquid(symbol)) {
    const end = Date.now();
    const res = await fetch(HYPERLIQUID, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "candleSnapshot", req: { coin: symbol.slice("HYPERLIQUID:".length), interval: name, startTime: end - count * interval * 1000, endTime: end } }),
    });
    if (res.status === 429) throw new Error("Hyperliquid is rate-limiting this machine; retrying shortly");
    if (!res.ok) throw new Error(`Hyperliquid ${res.status}`);
    const rows = ((await res.json()) ?? []) as { t: number; o: string; h: string; l: string; c: string; v: string; n: number }[];
    // Candles carry total volume only: split evenly, value from the typical price (as the core does).
    return rows.map((k) => ({ time: k.t / 1000, open: +k.o, high: +k.h, low: +k.l, close: +k.c, vbuy: +k.v / 2, vsell: +k.v / 2, pv: ((+k.h + +k.l + +k.c) / 3) * +k.v, count: k.n ?? 0 }));
  }
  const res = await fetch(`${BINANCE}?symbol=${symbol}&interval=${name}&limit=${count}`);
  if (!res.ok) throw new Error(`Binance ${res.status}`);
  const rows = (await res.json()) as (string | number)[][];
  return rows.map((k) => ({ time: Number(k[0]) / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], vbuy: +k[9], vsell: +k[5] - +k[9], pv: +k[7], count: Number(k[8]) }));
}

interface Engine {
  reset(series: string, bars: Candle[], symbol: string, interval: number): void;
  run(series: string, key: string, code: string, inputs: Record<string, unknown>): void;
  drop(series: string): void;
}

type Cached = Record<string, DailyForecast & { script: string }>;

export class DailyWatch {
  private values = new Map<string, DailyForecast>();
  private running = new Set<string>();
  private failed = new Map<string, string>();
  /** Tickers with too little daily history for the position to exist yet. */
  private warming = new Set<string>();

  constructor(
    private engine: Engine,
    private code: string,
    /** Fingerprint of the script, so an updated script recomputes. */
    private script: string,
    private onUpdate: (symbol: string) => void,
  ) {
    for (const [symbol, v] of Object.entries(this.loadCache())) if (v.script === script) this.values.set(symbol, v);
  }

  get(symbol: string): DailyForecast | undefined {
    return this.values.get(symbol);
  }

  /** Why a ticker has no value, if it failed. */
  error(symbol: string): string | undefined {
    return this.failed.get(symbol);
  }

  pending(symbol: string): boolean {
    return this.running.has(symbol);
  }

  /** Compute what's missing or older than the last daily close. */
  async refresh(symbols: string[]) {
    const due = lastClosedDay();
    for (const symbol of symbols) {
      const v = this.values.get(symbol);
      if ((v && v.asOf >= due) || this.running.has(symbol)) continue;
      this.running.add(symbol);
      this.failed.delete(symbol);
      this.onUpdate(symbol);
      try {
        const bars = await fetchBars(symbol, DAY, BARS);
        if (bars.length < 3) throw new Error("not enough daily history");
        if (bars.length <= WARMUP) this.warming.add(symbol);
        else this.warming.delete(symbol);
        const series = WATCH_PREFIX + symbol;
        this.engine.reset(series, bars, symbol, DAY);
        this.engine.run(series, WATCH_KEY, this.code, {});
      } catch (e) {
        this.running.delete(symbol);
        this.failed.set(symbol, e instanceof Error ? e.message : String(e));
        this.onUpdate(symbol);
      }
    }
  }

  /** A run finished (routed here by the series name). */
  onResult(series: string, result: IndicatorResult | undefined, error?: string) {
    const symbol = series.slice(WATCH_PREFIX.length);
    this.running.delete(symbol);
    // The series served its purpose; free its bars in the workers.
    this.engine.drop(series);
    const v = result && readForecast(result);
    // Still in the warm-up, the script's 0 means "no position yet", not "flat".
    if (v && this.warming.has(symbol)) v.position = NaN;
    if (v) {
      this.values.set(symbol, v);
      this.saveCache();
    } else this.failed.set(symbol, error ?? "no forecast");
    this.onUpdate(symbol);
  }

  private loadCache(): Cached {
    try {
      return JSON.parse(localStorage.getItem(CACHE) ?? "{}") as Cached;
    } catch {
      return {};
    }
  }

  private saveCache() {
    try {
      const out: Cached = {};
      for (const [s, v] of this.values) out[s] = { ...v, script: this.script };
      localStorage.setItem(CACHE, JSON.stringify(out));
    } catch {
      /* storage unavailable: recompute next time */
    }
  }
}
