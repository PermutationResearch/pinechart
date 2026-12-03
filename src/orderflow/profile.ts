// Volume profile of the bars on screen. Bars with footprint data add their
// exact volume per price; bars without it (before the footprint starts, or on
// timeframes where only recent bars have it) spread their buy and sell volume
// evenly over a high-low range: each finer bar's own range when finer bars are
// known (see intrabar.ts), else the bar's whole range. Rows are a round price step chosen from the
// visible price range, so the profile always spans what's on screen.

export interface ProfileBar {
  high: number;
  low: number;
  vbuy: number;
  vsell: number;
  /** Footprint levels (index -> [buy, sell]) at `bin` per level, when known. */
  levels?: Map<number, [number, number]>;
  /** Finer bars covering this one, used instead of its own range when there are no levels. */
  parts?: Omit<ProfileBar, "levels" | "parts">[];
}

/** Smallest round step (1, 2, 2.5 or 5 times a power of ten) at least `x`. */
export function niceStep(x: number): number {
  if (!(x > 0) || !Number.isFinite(x)) return 1;
  const decade = 10 ** Math.floor(Math.log10(x));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * decade >= x * (1 - 1e-9)) return m * decade;
  return 10 * decade;
}

/** Most rows one bar may be spread over; guards against a tiny step on a huge bar. */
const MAX_ROWS_PER_BAR = 2000;

/**
 * Buy and sell volume per row, rows being `floor(price / step)`. Footprint
 * levels land in the row holding their midpoint; other bars are shared out by
 * how much of their range each row covers.
 */
export function buildProfile(bars: ProfileBar[], step: number, bin: number): Map<number, [number, number]> {
  const rows = new Map<number, [number, number]>();
  const add = (r: number, buy: number, sell: number) => {
    const cell = rows.get(r);
    if (cell) {
      cell[0] += buy;
      cell[1] += sell;
    } else rows.set(r, [buy, sell]);
  };
  const spread = (b: Omit<ProfileBar, "levels" | "parts">) => {
    const lo = Math.min(b.low, b.high);
    const hi = Math.max(b.low, b.high);
    const r0 = Math.floor(lo / step);
    const r1 = Math.min(Math.floor(hi / step), r0 + MAX_ROWS_PER_BAR);
    if (r0 === r1 || !(hi > lo)) {
      add(r0, b.vbuy, b.vsell);
      return;
    }
    const span = Math.min(hi, (r1 + 1) * step) - lo;
    for (let r = r0; r <= r1; r++) {
      const share = (Math.min(hi, (r + 1) * step) - Math.max(lo, r * step)) / span;
      if (share > 0) add(r, b.vbuy * share, b.vsell * share);
    }
  };
  for (const b of bars) {
    if (b.levels?.size && bin > 0) {
      for (const [idx, [buy, sell]] of b.levels) add(Math.floor(((idx + 0.5) * bin) / step), buy, sell);
    } else if (b.parts?.length) {
      for (const p of b.parts) spread(p);
    } else spread(b);
  }
  return rows;
}
