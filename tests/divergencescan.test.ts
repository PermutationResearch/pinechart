import { describe, expect, it } from "vitest";
import { lastClosed, readScan } from "../src/divergencescan";

const H = 3600;
const bar = (i: number, high: number, low = high - 2) => ({ time: i * H, open: low, high, low, close: high, vbuy: 1, vsell: 1, pv: 0, count: 1 });

describe("divergence scan", () => {
  it("knows the last closed bar of each timeframe", () => {
    const now = Date.UTC(2026, 10, 1, 1, 30);
    expect(lastClosed(H, now)).toBe(Date.UTC(2026, 10, 1, 0) / 1000);
    expect(lastClosed(900, now)).toBe(Date.UTC(2026, 10, 1, 1, 15) / 1000);
    expect(lastClosed(86_400, now)).toBe(Date.UTC(2026, 9, 31) / 1000);
  });

  it("reads closed bars only and finds the divergence in the forecast plot", () => {
    const n = 80;
    // Two price highs (bars 20 and 60, the second higher) against two forecast highs (the second lower).
    const peak = (i: number, at: number, h: number) => Math.max(0, h * (1 - Math.abs(i - at) / 8));
    const bars = Array.from({ length: n + 1 }, (_, i) => bar(i, 100 + peak(i, 20, 10) + peak(i, 60, 15)));
    const forecast = bars.map((b, i) => ({ time: b.time, value: -2 + peak(i, 20, 12) + peak(i, 60, 8) }));
    // "Now" is inside bar n, so bar n is still open and is left out.
    const r = readScan(bars, H, { plots: [{ title: "Combined Forecast", points: forecast }] } as never, (n * H + 60) * 1000)!;
    expect(r.asOf).toBe((n - 1) * H);
    expect(r.divergences.map((d) => [d.kind, d.from.time, d.to.time, d.barsAgo])).toEqual([["bearish", 20 * H, 60 * H, n - 1 - 60]]);
  });

  it("has nothing without the forecast plot", () => {
    expect(readScan([bar(0, 1)], H, { plots: [] } as never, 10 * H * 1000)).toBeUndefined();
  });
});
