import { describe, expect, it } from "vitest";
import { alignForecast, findDivergences, MAX_GAP } from "../src/divergence";

const H = 3600;

/** Bars around a price path (high = price + 1, low = price - 1) and a forecast path. */
function series(price: number[], forecast: number[]) {
  return { bars: price.map((p, i) => ({ time: i * H, high: p + 1, low: p - 1 })), forecast };
}

/** A smooth hump of `height` centred on bar `at`, `width` bars to either side. */
const hump = (n: number, at: number, height: number, width = 8) =>
  Array.from({ length: n }, (_, i) => height * Math.max(0, 1 - Math.abs(i - at) / width));
const add = (...xs: number[][]) => xs[0].map((_, i) => xs.reduce((s, x) => s + x[i], 0));

describe("price vs forecast divergence", () => {
  it("finds a bearish one: price higher high, forecast lower high", () => {
    const n = 80;
    const price = add(Array(n).fill(100), hump(n, 20, 10), hump(n, 60, 15));
    const forecast = add(Array(n).fill(-2), hump(n, 20, 12), hump(n, 60, 8));
    const { bars } = series(price, forecast);
    const [d] = findDivergences(bars, forecast);
    expect(d.kind).toBe("bearish");
    expect([d.from.time, d.to.time]).toEqual([20 * H, 60 * H]);
    expect([d.from.price, d.to.price]).toEqual([111, 116]);
    expect([d.from.forecast, d.to.forecast]).toEqual([10, 6]);
    expect(d.barsAgo).toBe(n - 1 - 60);
  });

  it("finds a bullish one: price lower low, forecast higher low", () => {
    const n = 80;
    const price = add(Array(n).fill(100), hump(n, 20, -10), hump(n, 60, -15));
    const forecast = add(Array(n).fill(2), hump(n, 20, -12), hump(n, 60, -6));
    const [d] = findDivergences(series(price, forecast).bars, forecast);
    expect(d.kind).toBe("bullish");
    expect([d.from.price, d.to.price]).toEqual([89, 84]);
    expect(d.to.forecast).toBeGreaterThan(d.from.forecast);
  });

  it("ignores agreement, small readings and turning points too far apart", () => {
    const n = 80;
    const price = add(Array(n).fill(100), hump(n, 20, 10), hump(n, 60, 15));
    // Forecast confirms the new high.
    expect(findDivergences(series(price, add(hump(n, 20, 8), hump(n, 60, 12))).bars, add(hump(n, 20, 8), hump(n, 60, 12)))).toEqual([]);
    // The earlier forecast high is too weak to count (under 5 of ±20).
    const weak = add(hump(n, 20, 4), hump(n, 60, 2));
    expect(findDivergences(series(price, weak).bars, weak)).toEqual([]);
    // The forecast barely lower (under 3 points): not a disagreement worth listing.
    const flat = add(Array(n).fill(-2), hump(n, 20, 10), hump(n, 60, 9));
    expect(findDivergences(series(price, flat).bars, flat)).toEqual([]);
    // Further apart than MAX_GAP bars.
    const m = MAX_GAP + 60;
    const far = add(Array(m).fill(-2), hump(m, 20, 12), hump(m, 20 + MAX_GAP + 10, 8));
    const farPrice = add(Array(m).fill(100), hump(m, 20, 10), hump(m, 20 + MAX_GAP + 10, 15));
    expect(findDivergences(series(farPrice, far).bars, far)).toEqual([]);
  });

  it("does not use a turning point until five bars have confirmed it", () => {
    const n = 64;
    const price = add(Array(n).fill(100), hump(n, 20, 10), hump(n, 60, 15));
    const forecast = add(Array(n).fill(-2), hump(n, 20, 12), hump(n, 60, 8));
    expect(findDivergences(series(price, forecast).bars, forecast)).toEqual([]);
  });

  it("lines forecast points up with bars by time", () => {
    const bars = [{ time: 0 }, { time: H }, { time: 2 * H }];
    expect(alignForecast(bars, [{ time: H, value: 3 }, { time: 2 * H, value: 4 }])).toEqual([NaN, 3, 4]);
  });
});
