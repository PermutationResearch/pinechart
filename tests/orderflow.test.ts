import { describe, expect, it } from "vitest";
import { decodeCandle, decodeFootprint, decodeLevel, decodeSnapshot } from "../src/core";
import { periodStart, trailingAvwaps, type AvwapBar } from "../src/orderflow/avwap";
import { FootprintStore, imbalances, pocIndex, rebin, rowFactor, stacked, valueArea, type FpBar, type Row } from "../src/orderflow/footprint";
import { cellFontPx, fmtQty } from "../src/orderflow/layer";

describe("frames from the core", () => {
  it("reads traded value and latency stamps from a candle frame", () => {
    const v = new DataView(new ArrayBuffer(96));
    v.setUint8(0, 1);
    v.setUint8(1, 1);
    [60, 1, 2, 0.5, 1.5, 3, 4, 8.5, 6, 1000, 1005].forEach((x, i) => v.setFloat64(8 + i * 8, x, true));
    const live = decodeCandle(v.buffer);
    expect(live.bar).toEqual({ time: 60, open: 1, high: 2, low: 0.5, close: 1.5, vbuy: 3, vsell: 4, pv: 8.5, count: 6 });
    expect([live.closed, live.exchangeMs, live.sentMs]).toEqual([true, 1000, 1005]);
  });

  it("reads 72-byte bars from a snapshot", () => {
    const v = new DataView(new ArrayBuffer(16 + 2 * 72));
    v.setUint8(0, 2);
    v.setUint32(8, 2, true);
    v.setFloat64(16 + 72, 2, true);
    v.setFloat64(16 + 72 + 56, 7, true);
    v.setFloat64(16 + 72 + 64, 9, true);
    const bars = decodeSnapshot(v.buffer);
    expect(bars.map((b) => [b.time, b.pv, b.count])).toEqual([[0, 0, 0], [2, 7, 9]]);
  });

  it("reads a level update", () => {
    const v = new DataView(new ArrayBuffer(40));
    v.setUint8(0, 3);
    v.setFloat64(8, 120, true);
    v.setInt32(16, -3, true);
    v.setFloat64(24, 1.5, true);
    v.setFloat64(32, 2.25, true);
    expect(decodeLevel(v.buffer)).toEqual({ time: 120, idx: -3, buy: 1.5, sell: 2.25 });
  });

  it("reads a footprint snapshot laid out as core/src/proto.rs writes it", () => {
    // Same bars as the Rust fp_snapshot_frame_layout test.
    const v = new DataView(new ArrayBuffer(24 + 2 * 16 + 3 * 16));
    v.setUint8(0, 4);
    v.setUint32(4, 60, true);
    v.setUint32(8, 2, true);
    v.setFloat64(16, 0.5, true);
    const level = (off: number, idx: number, buy: number, sell: number) => {
      v.setInt32(off, idx, true);
      v.setFloat32(off + 4, buy, true);
      v.setFloat32(off + 8, sell, true);
    };
    v.setFloat64(24, 0, true);
    v.setUint32(32, 2, true);
    level(40, 20, 1, 0);
    level(56, 21, 0, 2);
    v.setFloat64(72, 60, true);
    v.setUint32(80, 1, true);
    level(88, 22, 4, 0);
    const s = decodeFootprint(v.buffer);
    expect([s.interval, s.bin]).toEqual([60, 0.5]);
    expect(s.bars.map((b) => [b.time, [...b.levels]])).toEqual([
      [0, [[20, [1, 0]], [21, [0, 2]]]],
      [60, [[22, [4, 0]]]],
    ]);
  });
});

const bar = (levels: [number, number, number][]): FpBar => ({ time: 0, levels: new Map(levels.map(([i, b, s]) => [i, [b, s]])) });
const rows = (r: [number, number, number][]): Row[] => r.map(([idx, buy, sell]) => ({ idx, buy, sell }));

describe("footprint calculations", () => {
  it("keeps the newest totals per level and replaces everything on a snapshot", () => {
    const st = new FootprintStore();
    st.apply({ time: 60, idx: 5, buy: 1, sell: 0 });
    st.apply({ time: 60, idx: 5, buy: 2, sell: 1 });
    expect(st.get(60)!.levels.get(5)).toEqual([2, 1]);
    st.setSnapshot({ interval: 60, bin: 1, bars: [{ time: 0, levels: new Map() }] });
    expect([st.get(60), st.firstTime()]).toEqual([undefined, 0]);
  });

  it("merges levels into coarser rows on the same grid, negatives included", () => {
    expect(rebin(bar([[-1, 1, 0], [0, 2, 0], [1, 0, 3], [5, 1, 1]]), 2)).toEqual(rows([[-1, 1, 0], [0, 2, 3], [2, 1, 1]]));
  });

  it("coarsens until a row is tall enough", () => {
    expect(rowFactor(6, 5)).toBe(1);
    expect(rowFactor(1.2, 5)).toBe(5);
    expect(rowFactor(0.01, 14)).toBe(2000);
  });

  it("finds the busiest row", () => {
    expect(pocIndex(rows([[0, 1, 1], [1, 5, 0], [2, 2, 2]]))).toBe(1);
    expect(pocIndex([])).toBe(-1);
  });

  it("flags diagonal imbalances: buy against the sell one row below, sell against the buy one row above", () => {
    const r = rows([
      [0, 0, 1], // lowest row: no row below, so no buy imbalance possible
      [1, 10, 2], // buy 10 vs sell below 1 -> buy imbalance at ratio 10
      [2, 3, 30], // sell 30 vs buy above 3 -> sell imbalance; buy 3 vs sell below 2 -> no
      [3, 3, 9], // highest row: no row above, so no sell imbalance
    ]);
    expect(imbalances(r, 10)).toEqual([
      { buy: false, sell: false },
      { buy: true, sell: false },
      { buy: false, sell: true },
      { buy: false, sell: false },
    ]);
    expect(imbalances(r, 10, 20).map((f) => f.buy || f.sell)).toEqual([false, false, true, false]);
    expect(imbalances(r, 0).some((f) => f.buy || f.sell)).toBe(false);
  });

  it("counts an empty diagonal as an imbalance and finds stacks of three", () => {
    const r = rows([[0, 0, 1], [1, 5, 0], [2, 5, 0], [3, 5, 0], [4, 1, 0]]);
    const f = imbalances(r, 3);
    expect(f.map((x) => x.buy)).toEqual([false, true, true, true, true]);
    expect(stacked(f, "buy")).toEqual([[1, 4]]);
    expect(stacked(f, "buy", 5)).toEqual([]);
  });

  it("grows the value area from the point of control toward the heavier side", () => {
    expect(valueArea([1, 2, 10, 3, 1], 0.7)).toEqual([2, 3]);
    // 13 of 17 after [2,3]; the row below (2) beats the row above (1), then the top row ties the bottom.
    expect(valueArea([1, 2, 10, 3, 1], 0.9)).toEqual([1, 4]);
    expect(valueArea([0, 0], 0.7)).toBeNull();
  });

  it("prints compact quantities", () => {
    expect([fmtQty(0), fmtQty(0.0123), fmtQty(3.14), fmtQty(42.4), fmtQty(1234), fmtQty(-25_000), fmtQty(3_200_000)]).toEqual(["0", ".012", "3.1", "42", "1.2k", "-25k", "3.2M"]);
  });
});

/** Hourly bars with a given high/low, unit volume and traded value at `vwap`. */
const hb = (h: number, high: number, low: number, vwap = (high + low) / 2, v = 1): AvwapBar => ({
  time: h * 3600,
  high,
  low,
  close: vwap,
  vbuy: v / 2,
  vsell: v / 2,
  pv: vwap * v,
});

describe("trailing anchored VWAP", () => {
  it("finds UTC day, Monday week and calendar month starts", () => {
    const thu = Date.UTC(2026, 9, 29, 15, 30) / 1000;
    expect(periodStart(thu, "D")).toBe(Date.UTC(2026, 9, 29) / 1000);
    expect(periodStart(thu, "W")).toBe(Date.UTC(2026, 9, 26) / 1000);
    expect(periodStart(thu, "M")).toBe(Date.UTC(2026, 9, 1) / 1000);
  });

  it("re-anchors on the bar that prints a new high and weights by traded value", () => {
    const bars = [hb(0, 10, 9), hb(1, 12, 10, 11, 1), hb(2, 11.5, 10, 10, 3), hb(3, 11, 9.5)];
    const [high] = trailingAvwaps(bars, ["D"]).filter((l) => l.side === "high");
    expect(high.anchor).toBe(3600);
    expect(high.points.map((p) => p.time)).toEqual([3600, 7200, 10800]);
    // (11*1 + 10*3) / 4
    expect(high.points[1].vwap).toBeCloseTo(41 / 4, 12);
    // bar VWAPs 11 (w1) and 10 (w3) around 10.25: variance (0.5625 + 3*0.0625)/4
    expect(high.points[1].sd).toBeCloseTo(Math.sqrt(0.75 / 4), 12);
  });

  it("uses nothing after the bar it is drawn on", () => {
    const bars: AvwapBar[] = [];
    let p = 100;
    for (let h = 0; h < 24 * 9; h++) {
      p += Math.sin(h * 1.7) * 2 + Math.cos(h * 0.3);
      bars.push(hb(h, p + 1 + (h % 5) * 0.3, p - 1 - (h % 3) * 0.4, p, 1 + (h % 7)));
    }
    const full = trailingAvwaps(bars, ["D", "W"], true);
    for (const k of [5, 30, 77, 150, bars.length]) {
      const prefix = trailingAvwaps(bars.slice(0, k), ["D", "W"], true);
      const at = bars[k - 1].time;
      for (const line of prefix) {
        const mine = line.points.find((q) => q.time === at);
        if (!mine) continue;
        const twin = full.find((l) => l.period === line.period && l.side === line.side && l.anchor === line.anchor && l.points.some((q) => q.time === at));
        expect(twin, `${line.period} ${line.side} anchored ${line.anchor}`).toBeDefined();
        const same = twin!.points.find((q) => q.time === at)!;
        expect([same.vwap, same.sd]).toEqual([mine.vwap, mine.sd]);
      }
    }
  });

  it("keeps last period's line running into the next until price touches it", () => {
    // Day 0 tops at hour 2; day 1 trades below that VWAP for two hours, then up through it.
    const day0 = [hb(0, 10, 9), hb(1, 11, 10), hb(2, 14, 12, 13), hb(3, 13, 12, 12.5)];
    const day1 = [hb(24, 11, 10), hb(25, 11.5, 10.5), hb(26, 14, 11), hb(27, 15, 14)];
    const lines = trailingAvwaps([...day0, ...day1], ["D"]);
    const prev = lines.find((l) => l.side === "high" && l.kind === "previous")!;
    expect(prev.anchor).toBe(2 * 3600);
    expect(prev.points.map((q) => q.time / 3600)).toEqual([2, 3, 24, 25, 26]);
    const cur = lines.find((l) => l.side === "high" && l.kind === "current")!;
    expect(cur.anchor).toBe(27 * 3600);
  });

  it("returns only current and previous lines unless the trail is asked for", () => {
    const bars = [0, 1, 2, 24, 25, 48, 49].map((h, i) => hb(h, 10 + i, 9));
    const plain = trailingAvwaps(bars, ["D"]);
    expect(new Set(plain.map((l) => l.kind))).toEqual(new Set(["current", "previous"]));
    expect(trailingAvwaps(bars, ["D"], true).filter((l) => l.kind === "superseded").length).toBeGreaterThan(0);
  });
});

describe("cell numbers fit the view", () => {
  // Monospace: every character 0.6 em wide.
  const measure = (t: string, px: number) => t.length * px * 0.6;

  it("uses the largest font at which every pair fits its half of the cell", () => {
    // 60 px cell: halves of 26 px usable; "1.2k" at 10 px is 24 px, at 11 px 26.4 px.
    expect(cellFontPx(20, 60, [["1.2k", "42"], ["3", "0"]], measure)).toBe(10);
  });

  it("is capped by the row height, and prints nothing when even the smallest font won't fit", () => {
    expect(cellFontPx(10, 200, [["1", "2"]], measure)).toBe(8);
    expect(cellFontPx(9, 200, [["1", "2"]], measure)).toBeNull();
    expect(cellFontPx(20, 30, [["12.5k", "3"]], measure)).toBeNull();
  });

  it("centres single values across the whole cell", () => {
    // "-25k" needs 4 x 0.6 x px <= 36: 11 px gives 26.4.
    expect(cellFontPx(20, 40, [["-25k"]], measure)).toBe(11);
  });
});
