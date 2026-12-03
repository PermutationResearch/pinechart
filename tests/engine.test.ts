import { describe, expect, it } from "vitest";
import { metrics, simulate, type Bar, type Orders } from "../src/backtest/engine";

const bar = (i: number, o: number, h: number, l: number, c: number): Bar => ({ time: i * 60_000, open: o, high: h, low: l, close: c });
const cfg = { startBalance: 10_000, wel: 0.5, feeRate: 0, startIndex: 0 };
const none: Orders = { level: NaN, size: 0, tp: NaN };

describe("simulate", () => {
  it("fills an entry at the level, then takes profit at the target", () => {
    const bars = [bar(0, 100, 101, 99, 100), bar(1, 100, 100, 94, 95), bar(2, 95, 106, 95, 105)];
    const r = simulate(bars, (i, s) => (i === 1 ? { level: 95, size: 0.2, tp: NaN } : s.q > 0 ? { ...none, tp: 104 } : none), cfg);
    expect(r.fills).toEqual([{ i: 1, time: 60_000, price: 95, size: 0.2 }]);
    // notional 0.2 × 0.5 × 10,000 = 1,000 at 95, sold at 104
    expect(r.exits[0].price).toBe(104);
    expect(r.exits[0].pnl).toBeCloseTo((1000 / 95) * 104 - 1000, 6);
    expect(r.endState.q).toBe(0);
  });

  it("fills at the open when the bar gaps through the order", () => {
    const bars = [bar(0, 90, 91, 89, 90), bar(1, 120, 121, 119, 120)];
    const r = simulate(bars, (i, s) => (i === 0 ? { level: 95, size: 0.1, tp: NaN } : s.q > 0 ? { ...none, tp: 100 } : none), cfg);
    expect(r.fills[0].price, "gap down: bought at the open").toBe(90);
    expect(r.exits[0].price, "gap up: sold at the open").toBe(120);
  });

  it("checks the take-profit before a new entry and allows one fill per bar", () => {
    const bars = [bar(0, 100, 100, 95, 96), bar(1, 96, 110, 80, 100)];
    const r = simulate(bars, (_, s) => ({ level: s.fills === 0 ? 95 : 85, size: 0.2, tp: s.q > 0 ? 105 : NaN }), cfg);
    expect(r.fills.map((f) => f.i)).toEqual([0]);
    expect(r.exits.map((e) => e.i), "bar 1 reaches both; the exit wins").toEqual([1]);
  });

  it("caps inventory at the full WEL", () => {
    const bars = Array.from({ length: 10 }, (_, i) => bar(i, 100 - i, 100 - i, 99 - i, 99.5 - i));
    const r = simulate(bars, (i) => ({ level: 100 - i, size: 0.4, tp: NaN }), cfg);
    expect(r.endState.q).toBeCloseTo(1, 12);
    expect(r.fills.length).toBe(3); // 0.4 + 0.4 + 0.2
  });

  it("charges the fee on both sides", () => {
    const bars = [bar(0, 100, 100, 99, 100), bar(1, 100, 101, 100, 101)];
    const r = simulate(bars, (i, s) => (i === 0 ? { level: 100, size: 1, tp: NaN } : s.q > 0 ? { ...none, tp: 100 } : none), { ...cfg, feeRate: 0.001 });
    // 5,000 notional in and out at the same price: two fees of 5.
    expect(r.feesPaid).toBeCloseTo(10, 9);
    expect(r.equity.at(-1)).toBeCloseTo(9_990, 9);
  });
});

describe("metrics", () => {
  it("measures return and peak-to-trough drawdown on mark-to-market equity", () => {
    const bars = [bar(0, 100, 100, 100, 100), bar(1, 100, 100, 50, 50), bar(2, 50, 100, 50, 100)];
    const r = simulate(bars, (i) => (i === 0 ? { level: 100, size: 1, tp: NaN } : none), cfg);
    const m = metrics(r, 10_000, 60_000);
    // Half the balance in the position; price halves, then recovers.
    expect(m.maxDrawdownPct).toBeCloseTo(25, 9);
    expect(m.returnPct).toBeCloseTo(0, 9);
    expect(m.openAtEnd).toBe(true);
    expect(m.worstOpenLossPct).toBeCloseTo(-25, 9);
  });
});
