// Scans the watchlist for price vs Combined Forecast divergences on one
// timeframe: each ticker's newest bars run through the forecast script as a
// Pine series of its own (all pinned to one worker by one indicator key, as
// the daily watch does), and divergence.ts reads the forecast line against
// price. Results are kept per closed bar, so a ticker is recomputed only once
// a new bar has closed.

import type { Candle } from "./core";
import { fetchBars } from "./dailywatch";
import { alignForecast, findDivergences, type Divergence } from "./divergence";
import type { IndicatorResult } from "./indicator";

/** The timeframes the backtest covered (scripts/backtest-divergence.ts). */
export const SCAN_INTERVALS: [string, number][] = [["4h", 14400], ["1h", 3600], ["1D", 86_400]];
export const DEFAULT_INTERVAL = 14400;
/** Bars per ticker: enough for the forecast's longest lookbacks, then MAX_GAP bars to compare. */
const BARS = 1000;
// v2: divergences need a 3-point forecast gap.
const CACHE = "pinechart.divergence.v2";
export const SCAN_KEY = "divergence-scan";
export const SCAN_PREFIX = "div:";
const FORECAST = "Combined Forecast";

export interface ScanResult {
  /** Open time (s) of the last closed bar the scan used. */
  asOf: number;
  divergences: Divergence[];
}

/** Open time (s) of the last closed bar of `interval`. */
export const lastClosed = (interval: number, nowMs = Date.now()) => Math.floor(nowMs / 1000 / interval) * interval - interval;

const id = (symbol: string, interval: number) => `${interval}|${symbol}`;
const seriesOf = (symbol: string, interval: number) => `${SCAN_PREFIX}${interval}:${symbol}`;

/** Divergences from a run's forecast line, on the bars that had closed. */
export function readScan(bars: Candle[], interval: number, r: Pick<IndicatorResult, "plots">, nowMs = Date.now()): ScanResult | undefined {
  const points = r.plots.find((p) => p.title === FORECAST)?.points;
  const due = lastClosed(interval, nowMs);
  const closed = bars.filter((b) => b.time <= due);
  if (!points || !closed.length) return undefined;
  return { asOf: closed[closed.length - 1].time, divergences: findDivergences(closed, alignForecast(closed, points)) };
}

interface Engine {
  reset(series: string, bars: Candle[], symbol: string, interval: number): void;
  run(series: string, key: string, code: string, inputs: Record<string, unknown>): void;
  drop(series: string): void;
}

type Cached = Record<string, ScanResult & { script: string }>;

export class DivergenceScan {
  private results = new Map<string, ScanResult>();
  private running = new Map<string, Candle[]>();
  private failed = new Map<string, string>();

  constructor(
    private engine: Engine,
    private code: string,
    /** Fingerprint of the script, so an updated script recomputes. */
    private script: string,
    private onUpdate: () => void,
  ) {
    for (const [k, v] of Object.entries(this.loadCache())) if (v.script === script) this.results.set(k, { asOf: v.asOf, divergences: v.divergences });
  }

  get(symbol: string, interval: number) {
    return this.results.get(id(symbol, interval));
  }

  pending(symbol: string, interval: number) {
    return this.running.has(seriesOf(symbol, interval));
  }

  error(symbol: string, interval: number) {
    return this.failed.get(id(symbol, interval));
  }

  /** Compute what's missing or older than the last closed bar. */
  async refresh(symbols: string[], interval: number) {
    const due = lastClosed(interval);
    for (const symbol of symbols) {
      const series = seriesOf(symbol, interval);
      const r = this.results.get(id(symbol, interval));
      if ((r && r.asOf >= due) || this.running.has(series)) continue;
      this.running.set(series, []);
      this.failed.delete(id(symbol, interval));
      this.onUpdate();
      try {
        const bars = await fetchBars(symbol, interval, BARS);
        if (bars.length < 50) throw new Error("not enough history");
        this.running.set(series, bars);
        this.engine.reset(series, bars, symbol, interval);
        this.engine.run(series, SCAN_KEY, this.code, {});
      } catch (e) {
        this.running.delete(series);
        this.failed.set(id(symbol, interval), e instanceof Error ? e.message : String(e));
        this.onUpdate();
      }
    }
  }

  /** A run finished (routed here by the series name). */
  onResult(series: string, result: IndicatorResult | undefined, error?: string) {
    const bars = this.running.get(series);
    this.running.delete(series);
    this.engine.drop(series);
    const rest = series.slice(SCAN_PREFIX.length);
    const cut = rest.indexOf(":");
    const interval = Number(rest.slice(0, cut));
    const key = id(rest.slice(cut + 1), interval);
    const r = bars && result && readScan(bars, interval, result);
    if (r) {
      this.results.set(key, r);
      this.saveCache();
    } else this.failed.set(key, error ?? "no forecast");
    this.onUpdate();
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
      for (const [k, v] of this.results) out[k] = { ...v, script: this.script };
      localStorage.setItem(CACHE, JSON.stringify(out));
    } catch {
      /* storage unavailable: recompute next time */
    }
  }
}
