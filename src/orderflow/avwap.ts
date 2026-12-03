// Trailing anchored VWAP, the way Market Monkey's VWAP Suite draws it: per
// period (UTC day, week, month) one VWAP anchored at the bar that made the
// period's high so far and one at the bar that made its low. A new extreme
// moves the anchor to that bar the moment it prints, so there is no swing
// confirmation delay. When a period ends, its last lines keep running on new
// bars until price touches them (an untested "naked" VWAP).
//
// Weighting uses each bar's traded value (pv = sum of price x qty from the
// core), so the VWAP is the exact volume-weighted trade price, not an hlc3
// estimate. Bands are the volume-weighted standard deviation of bar VWAPs
// around the line.

export type Period = "D" | "W" | "M";
export type Side = "high" | "low";

export interface AvwapBar {
  time: number;
  high: number;
  low: number;
  close: number;
  vbuy: number;
  vsell: number;
  pv: number;
}

export interface AvwapPoint {
  time: number;
  vwap: number;
  /** Volume-weighted standard deviation of bar VWAPs since the anchor. */
  sd: number;
}

export interface AvwapLine {
  period: Period;
  side: Side;
  /** Bar time of the anchor. */
  anchor: number;
  /** current: this period's live anchor. previous: last period's, until touched.
   * superseded: an anchor a later extreme replaced, or an older period (trail only). */
  kind: "current" | "previous" | "superseded";
  points: AvwapPoint[];
}

export const PERIOD_SECS: Record<Period, number> = { D: 86_400, W: 604_800, M: 28 * 86_400 };

/** Start of the UTC period containing `sec`: day, Monday-opened week, calendar month. */
export function periodStart(sec: number, p: Period): number {
  if (p === "D") return Math.floor(sec / 86_400) * 86_400;
  // The epoch was a Thursday; Monday 1970-01-05 is four days later.
  if (p === "W") return Math.floor((sec - 4 * 86_400) / 604_800) * 604_800 + 4 * 86_400;
  const d = new Date(sec * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
}

interface Sums {
  v: number;
  pv: number;
  p2v: number;
}

function add(s: Sums, b: AvwapBar) {
  const v = b.vbuy + b.vsell;
  if (!(v > 0) || !(b.pv > 0)) return;
  s.v += v;
  s.pv += b.pv;
  s.p2v += (b.pv * b.pv) / v;
}

function point(s: Sums, b: AvwapBar): AvwapPoint {
  if (!(s.v > 0)) return { time: b.time, vwap: (b.high + b.low + b.close) / 3, sd: 0 };
  const vwap = s.pv / s.v;
  return { time: b.time, vwap, sd: Math.sqrt(Math.max(0, s.p2v / s.v - vwap * vwap)) };
}

/**
 * Lines for each period and side over `bars` (oldest first). Without `trail`
 * only the current and previous period's lines come back; with it, every
 * superseded anchor and older period too.
 */
export function trailingAvwaps(bars: AvwapBar[], periods: Period[], trail = false): AvwapLine[] {
  const out: AvwapLine[] = [];
  for (const period of periods) {
    for (const side of ["high", "low"] as const) {
      const beyond = side === "high" ? (a: number, b: number) => a > b : (a: number, b: number) => a < b;
      let key = NaN;
      let extreme = NaN;
      let cur: { line: AvwapLine; s: Sums } | null = null;
      let prev: { line: AvwapLine; s: Sums; touched: boolean } | null = null;
      for (const b of bars) {
        const k = periodStart(b.time, period);
        if (k !== key) {
          if (prev && trail) out.push({ ...prev.line, kind: "superseded" });
          prev = cur ? { line: { ...cur.line, kind: "previous" }, s: cur.s, touched: false } : null;
          cur = null;
          key = k;
          extreme = NaN;
        }
        if (prev && !prev.touched) {
          add(prev.s, b);
          const pt = point(prev.s, b);
          prev.line.points.push(pt);
          prev.touched = b.low <= pt.vwap && pt.vwap <= b.high;
        }
        const ext = side === "high" ? b.high : b.low;
        if (!cur || beyond(ext, extreme)) {
          if (cur && trail) out.push({ ...cur.line, kind: "superseded" });
          extreme = ext;
          cur = { line: { period, side, anchor: b.time, kind: "current", points: [] }, s: { v: 0, pv: 0, p2v: 0 } };
        }
        add(cur.s, b);
        cur.line.points.push(point(cur.s, b));
      }
      if (prev) out.push(prev.line);
      if (cur) out.push(cur.line);
    }
  }
  return out;
}
