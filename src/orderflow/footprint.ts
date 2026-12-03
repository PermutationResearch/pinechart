// Footprint data from the core (kinds 3 and 4 in core/src/proto.rs) and the
// pure calculations drawn from it: coarser rows, point of control, diagonal
// imbalances, stacked imbalances and the value area. Everything is exact
// arithmetic on traded volume; nothing is smoothed or confirmed later.

/** One footprint bar: level index -> [taker buy, taker sell]. Price = idx * bin. */
export interface FpBar {
  time: number;
  levels: Map<number, [number, number]>;
}

export interface FpSnapshot {
  interval: number;
  bin: number;
  bars: FpBar[];
}

export interface FpLevel {
  time: number;
  idx: number;
  buy: number;
  sell: number;
}

/** One row after coarsening; `idx` is in units of the coarse row. */
export interface Row {
  idx: number;
  buy: number;
  sell: number;
}

export class FootprintStore {
  bin = 0;
  private bars = new Map<number, FpBar>();
  /** Bumped on every change so drawing can skip unchanged work. */
  version = 0;

  setSnapshot(s: FpSnapshot) {
    this.bin = s.bin;
    this.bars = new Map(s.bars.map((b) => [b.time, b]));
    this.version++;
  }

  clear() {
    this.bin = 0;
    this.bars.clear();
    this.version++;
  }

  apply(u: FpLevel) {
    let bar = this.bars.get(u.time);
    if (!bar) this.bars.set(u.time, (bar = { time: u.time, levels: new Map() }));
    bar.levels.set(u.idx, [u.buy, u.sell]);
    this.version++;
  }

  get(time: number): FpBar | undefined {
    return this.bars.get(time);
  }

  /** Time of the oldest bar with footprint data. */
  firstTime(): number | undefined {
    let first: number | undefined;
    for (const t of this.bars.keys()) if (first === undefined || t < first) first = t;
    return first;
  }
}

/** Group base levels into rows of `factor` levels, ascending by price. */
export function rebin(bar: FpBar, factor: number): Row[] {
  const rows = new Map<number, Row>();
  for (const [idx, [buy, sell]] of bar.levels) {
    const r = Math.floor(idx / factor);
    const row = rows.get(r);
    if (row) {
      row.buy += buy;
      row.sell += sell;
    } else rows.set(r, { idx: r, buy, sell });
  }
  return [...rows.values()].sort((a, b) => a.idx - b.idx);
}

/** Row factors tried when coarsening: whole multiples, so rows stay on the base grid. */
const FACTORS = [1, 2, 4, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000];

/** Smallest factor whose row is at least `minPx` tall, given the pixel height of one base level. */
export function rowFactor(levelPx: number, minPx: number): number {
  if (!(levelPx > 0)) return FACTORS[FACTORS.length - 1];
  return FACTORS.find((f) => f * levelPx >= minPx) ?? FACTORS[FACTORS.length - 1];
}

/** Index into `rows` of the busiest row (ties: the lower price), or -1. */
export function pocIndex(rows: Row[]): number {
  let best = -1;
  let most = -1;
  rows.forEach((r, i) => {
    const v = r.buy + r.sell;
    if (v > most) {
      most = v;
      best = i;
    }
  });
  return best;
}

export interface Imbalance {
  /** Buyers lifted this row `ratio` times harder than sellers hit the row below. */
  buy: boolean;
  /** Sellers hit this row `ratio` times harder than buyers lifted the row above. */
  sell: boolean;
}

/**
 * Diagonal imbalances, as footprint tools define them: buy volume at a price
 * against sell volume one row lower, sell volume against buy volume one row
 * higher. A side with no volume on the diagonal counts as an imbalance once
 * it reaches `minVolume`; the bar's lowest row has no row below to compare
 * (and the highest none above), so it can't be flagged on that side.
 */
export function imbalances(rows: Row[], ratio: number, minVolume = 0): Imbalance[] {
  const at = new Map(rows.map((r) => [r.idx, r]));
  const lo = rows.length ? rows[0].idx : 0;
  const hi = rows.length ? rows[rows.length - 1].idx : 0;
  if (!(ratio > 0)) return rows.map(() => ({ buy: false, sell: false }));
  return rows.map((r) => {
    const below = at.get(r.idx - 1)?.sell ?? 0;
    const above = at.get(r.idx + 1)?.buy ?? 0;
    return {
      buy: r.idx > lo && r.buy > 0 && r.buy >= minVolume && r.buy >= ratio * below,
      sell: r.idx < hi && r.sell > 0 && r.sell >= minVolume && r.sell >= ratio * above,
    };
  });
}

/** Runs of at least `min` consecutive rows imbalanced on the same side, as [first, last] row indices. */
export function stacked(flags: Imbalance[], side: "buy" | "sell", min = 3): [number, number][] {
  const out: [number, number][] = [];
  let start = -1;
  flags.forEach((f, i) => {
    if (f[side]) {
      if (start < 0) start = i;
    } else {
      if (start >= 0 && i - start >= min) out.push([start, i - 1]);
      start = -1;
    }
  });
  if (start >= 0 && flags.length - start >= min) out.push([start, flags.length - 1]);
  return out;
}

/**
 * Value area: starting from the point of control, add whichever neighbouring
 * row holds more volume until `share` of all volume is covered. Returns
 * [low, high] row indices into `totals`, or null when there is no volume.
 */
export function valueArea(totals: number[], share = 0.7): [number, number] | null {
  const sum = totals.reduce((a, b) => a + b, 0);
  if (!(sum > 0)) return null;
  let poc = 0;
  totals.forEach((v, i) => {
    if (v > totals[poc]) poc = i;
  });
  let lo = poc;
  let hi = poc;
  let have = totals[poc];
  while (have < share * sum && (lo > 0 || hi < totals.length - 1)) {
    const down = lo > 0 ? totals[lo - 1] : -1;
    const up = hi < totals.length - 1 ? totals[hi + 1] : -1;
    if (up >= down) have += totals[++hi];
    else have += totals[--lo];
  }
  return [lo, hi];
}
