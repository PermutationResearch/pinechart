// Price vs Combined Forecast divergences: price makes a higher high while the
// forecast makes a lower high (bearish), or a lower low against a higher
// forecast low (bullish). Turning points are found on the forecast, the usual
// oscillator-divergence convention: a pivot is the highest (lowest) value
// PIVOT bars either side, so it is only known PIVOT bars after it happened.
// Price at a pivot is the high (low) of the bars within PRICE_REACH of it,
// since the forecast can turn a bar before or after price. Pattern detection;
// scripts/backtest-divergence.ts found no edge (claudedocs/2026-11-01-divergence-backtest.md).

/** Bars either side of a forecast turning point. */
export const PIVOT = 5;
/** Bars apart the two turning points may be. */
export const MIN_GAP = 5;
export const MAX_GAP = 100;
/** The earlier turning point must be a real reading: at least this far from 0 (of ±20). */
export const MIN_EXTREME = 5;
/** The forecast must disagree by at least this much between the two turning points. */
export const MIN_SPREAD = 3;
/** Bars around a forecast pivot searched for price's high or low. */
export const PRICE_REACH = 2;

export interface Bar {
  time: number;
  high: number;
  low: number;
}

export interface Point {
  time: number;
  price: number;
  forecast: number;
}

export interface Divergence {
  kind: "bearish" | "bullish";
  from: Point;
  to: Point;
  /** Closed bars since the later turning point. */
  barsAgo: number;
}

/** Whether `v[i]` is a turning point: a high (dir 1) or low (-1) over PIVOT bars either side. */
export const pivotAt = (v: number[], i: number, dir: 1 | -1) => {
  const x = v[i];
  if (!Number.isFinite(x)) return false;
  for (let j = i - PIVOT; j <= i + PIVOT; j++) {
    if (j === i) continue;
    const y = v[j];
    if (!Number.isFinite(y)) return false;
    // Strict on the left, so a flat top counts once (at its first bar).
    if (j < i ? dir * (y - x) >= 0 : dir * (y - x) > 0) return false;
  }
  return true;
};

/**
 * The latest divergence of each kind on closed bars. `forecast` holds one
 * value per bar (NaN where the script had none); the last bar, still open, is
 * left out by the caller.
 */
export function findDivergences(bars: Bar[], forecast: number[]): Divergence[] {
  const n = Math.min(bars.length, forecast.length);
  const out: Divergence[] = [];
  for (const dir of [1, -1] as const) {
    const pivots: number[] = [];
    for (let i = PIVOT; i < n - PIVOT; i++) if (pivotAt(forecast, i, dir)) pivots.push(i);
    const last = pivots[pivots.length - 1];
    if (last === undefined) continue;
    const price = (i: number) => {
      let p = dir === 1 ? -Infinity : Infinity;
      for (let j = Math.max(0, i - PRICE_REACH); j <= Math.min(n - 1, i + PRICE_REACH); j++) p = dir === 1 ? Math.max(p, bars[j].high) : Math.min(p, bars[j].low);
      return p;
    };
    const to = { time: bars[last].time, price: price(last), forecast: forecast[last] };
    // Of the earlier turning points in range, the one the forecast fell (rose) furthest from.
    let best: Point | undefined;
    for (const i of pivots) {
      const gap = last - i;
      if (gap < MIN_GAP || gap > MAX_GAP) continue;
      const f = forecast[i];
      const p = price(i);
      const diverges = dir === 1 ? f >= MIN_EXTREME && f - to.forecast >= MIN_SPREAD && p < to.price : f <= -MIN_EXTREME && to.forecast - f >= MIN_SPREAD && p > to.price;
      if (diverges && (!best || dir * (f - best.forecast) > 0)) best = { time: bars[i].time, price: p, forecast: f };
    }
    if (best) out.push({ kind: dir === 1 ? "bearish" : "bullish", from: best, to, barsAgo: n - 1 - last });
  }
  return out.sort((a, b) => a.barsAgo - b.barsAgo);
}

/** Forecast values lined up with `bars` by time (NaN where missing). */
export function alignForecast(bars: { time: number }[], points: { time: number; value: number }[]): number[] {
  const at = new Map(points.map((p) => [p.time, p.value]));
  return bars.map((b) => at.get(b.time) ?? NaN);
}
