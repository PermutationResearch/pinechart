// Finer bars inside the chart's bars, for the volume profile's estimate where
// there is no footprint: spreading each 1-minute bar over its own range puts
// volume much closer to where it traded than spreading a whole 1h bar over its
// range. The finest interval that keeps the visible span under SUB_BAR_LIMIT
// bars is used (1m, then 5m, 15m, 1h), and only ranges not held yet are fetched.

import { isHyperliquid } from "../symbols";

export interface SubBar {
  /** Open time, seconds. */
  time: number;
  high: number;
  low: number;
  vbuy: number;
  vsell: number;
}

const SUB_INTERVALS = [60, 300, 900, 3600] as const;
const NAME: Record<number, string> = { 60: "1m", 300: "5m", 900: "15m", 3600: "1h" };
/** Most finer bars fetched for one view (10 Binance pages, two Hyperliquid requests). */
export const SUB_BAR_LIMIT = 10_000;
const BINANCE = "https://data-api.binance.vision/api/v3/klines";
const HYPERLIQUID = "https://api.hyperliquid.xyz/info";
/** Wait for scrolling and zooming to settle before fetching. */
const SETTLE_MS = 250;

/** The finer interval to use for a view, or null when none is finer than the chart and short enough. */
export function pickSubInterval(chartInterval: number, spanSecs: number): number | null {
  return SUB_INTERVALS.find((s) => s < chartInterval && spanSecs / s <= SUB_BAR_LIMIT) ?? null;
}

/** Ranges of [from, to] (seconds) not inside the held range. */
export function uncovered(held: [number, number] | null, from: number, to: number): [number, number][] {
  if (!held || to < held[0] || from > held[1]) return [[from, to]];
  const out: [number, number][] = [];
  if (from < held[0]) out.push([from, held[0] - 1]);
  if (to > held[1]) out.push([held[1] + 1, to]);
  return out;
}

type Fetcher = (symbol: string, sub: number, from: number, to: number) => Promise<SubBar[]>;

interface Held {
  sub: number;
  /** Seconds covered, inclusive; only bars that had closed by the fetch count. */
  range: [number, number];
  bars: SubBar[];
}

export class IntrabarSource {
  private held = new Map<string, Held>();
  private timer?: ReturnType<typeof setTimeout>;
  /** The range the pending timer will load; repaints asking for the same one leave it running. */
  private pendingKey = "";
  private busy = false;

  constructor(
    private onData: () => void,
    private fetcher: Fetcher = fetchSubBars,
  ) {}

  /** Ask for finer bars over [from, to] (seconds); `onData` fires once they're in. */
  want(symbol: string, chartInterval: number, from: number, to: number) {
    const sub = pickSubInterval(chartInterval, to - from);
    if (sub === null) return;
    const h = this.held.get(symbol);
    const have = h && h.sub === sub ? h.range : null;
    if (!uncovered(have, from, Math.min(to, closedBefore(sub))).length) return;
    // Every live trade repaints the chart and lands here: only a different
    // range (a scroll, a zoom, a new bar) restarts the wait.
    const key = `${symbol}|${sub}|${from}|${to}`;
    if (key === this.pendingKey) return;
    this.pendingKey = key;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.pendingKey = "";
      void this.load(symbol, sub, from, to);
    }, SETTLE_MS);
  }

  /** Finer bars inside [start, end) seconds when that whole window is held, else null. */
  inside(symbol: string, start: number, end: number): SubBar[] | null {
    const h = this.held.get(symbol);
    if (!h || start < h.range[0] || end - 1 > h.range[1] + h.sub - 1) return null;
    const lo = lowerBound(h.bars, start);
    const out: SubBar[] = [];
    for (let i = lo; i < h.bars.length && h.bars[i].time < end; i++) out.push(h.bars[i]);
    return out.length ? out : null;
  }

  private async load(symbol: string, sub: number, from: number, to: number) {
    if (this.busy) return;
    this.busy = true;
    try {
      const end = Math.min(to, closedBefore(sub));
      const prev = this.held.get(symbol);
      const keep = prev && prev.sub === sub ? prev : null;
      const ranges = uncovered(keep?.range ?? null, from, end);
      const fetched = await Promise.all(ranges.map(([a, b]) => this.fetcher(symbol, sub, a, b)));
      const byTime = new Map<number, SubBar>();
      for (const b of keep?.bars ?? []) byTime.set(b.time, b);
      for (const list of fetched) for (const b of list) byTime.set(b.time, b);
      // A disjoint new range replaces the old one rather than leaving a hole in "covered".
      const contiguous = keep && ranges.every(([a, b]) => b + 1 >= keep.range[0] && a - 1 <= keep.range[1]);
      const range: [number, number] = keep && contiguous ? [Math.min(from, keep.range[0]), Math.max(end, keep.range[1])] : [from, end];
      const bars = [...byTime.values()].filter((b) => b.time >= range[0] && b.time <= range[1]).sort((a, b) => a.time - b.time);
      if (!bars.length) return;
      // The venue may hold less history than asked for (Hyperliquid keeps 5,000 candles):
      // coverage starts at the oldest bar actually returned.
      range[0] = Math.max(range[0], bars[0].time);
      this.held.set(symbol, { sub, range, bars });
      this.onData();
    } catch {
      // No finer data (unknown pair, network): the profile keeps its coarser estimate.
    } finally {
      this.busy = false;
    }
  }
}

/** Open time of the newest bar of `sub` that has closed. */
const closedBefore = (sub: number) => Math.floor(Date.now() / 1000 / sub) * sub - sub;

function lowerBound(bars: SubBar[], t: number): number {
  let lo = 0, hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Binance klines (with taker buy volume) or Hyperliquid candles (no side split: halves). */
async function fetchSubBars(symbol: string, sub: number, from: number, to: number): Promise<SubBar[]> {
  const interval = NAME[sub];
  if (isHyperliquid(symbol)) {
    const coin = symbol.slice("HYPERLIQUID:".length);
    const out: SubBar[] = [];
    // At most 5,000 candles per request.
    for (let a = from; a <= to; a += sub * 5000) {
      const b = Math.min(to, a + sub * 4999);
      const res = await fetch(HYPERLIQUID, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: a * 1000, endTime: b * 1000 + sub * 1000 - 1 } }),
      });
      if (!res.ok) throw new Error(`Hyperliquid ${res.status}`);
      const rows = ((await res.json()) ?? []) as { t: number; h: string; l: string; v: string }[];
      for (const r of rows) out.push({ time: r.t / 1000, high: +r.h, low: +r.l, vbuy: +r.v / 2, vsell: +r.v / 2 });
    }
    return out;
  }
  const pages: [number, number][] = [];
  for (let a = from; a <= to; a += sub * 1000) pages.push([a, Math.min(to, a + sub * 999)]);
  const out: SubBar[] = [];
  for (let i = 0; i < pages.length; i += 4) {
    const batch = await Promise.all(
      pages.slice(i, i + 4).map(async ([a, b]) => {
        const res = await fetch(`${BINANCE}?symbol=${symbol}&interval=${interval}&startTime=${a * 1000}&endTime=${b * 1000}&limit=1000`);
        if (!res.ok) throw new Error(`Binance ${res.status}`);
        return (await res.json()) as (string | number)[][];
      }),
    );
    for (const rows of batch)
      for (const k of rows) {
        const vol = +k[5];
        const buy = +k[9];
        out.push({ time: Number(k[0]) / 1000, high: +k[2], low: +k[3], vbuy: buy, vsell: vol - buy });
      }
  }
  return out;
}
