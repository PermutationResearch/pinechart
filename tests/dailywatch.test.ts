import { describe, expect, it } from "vitest";
import { closedValue, lastClosedDay, readForecast } from "../src/dailywatch";

const pts = (values: number[]) => values.map((value, i) => ({ time: 86_400 * (100 + i), value }));

describe("daily forecast in the watchlist", () => {
  it("reads the last closed daily bar, not the one still open", () => {
    expect(closedValue(pts([1, 2, 3]))).toEqual({ time: 86_400 * 101, value: 2 });
    expect(closedValue(pts([1]))).toBeUndefined();
  });

  it("takes the forecast and turns the x20 position plot back into a share", () => {
    const r = { plots: [
      { title: "Combined Forecast", points: pts([4, 8.4, 9]) },
      { title: "Position ×20 (vol-sized)", points: pts([2, 8.4, 9]) },
    ] } as never;
    const f = readForecast(r)!;
    expect([f.forecast, f.asOf]).toEqual([8.4, 86_400 * 101]);
    expect(f.position).toBeCloseTo(0.42, 12);
  });

  it("has no position during the warm-up and nothing without a forecast", () => {
    const warm = { plots: [{ title: "Combined Forecast", points: pts([1, -3, 2]) }, { title: "Position ×20 (vol-sized)", points: pts([NaN, NaN, NaN]) }] } as never;
    expect(readForecast(warm)?.position).toBeNaN();
    expect(readForecast({ plots: [] } as never)).toBeUndefined();
  });

  it("knows the last closed UTC day", () => {
    expect(lastClosedDay(Date.UTC(2026, 9, 31, 23, 50))).toBe(Date.UTC(2026, 9, 30) / 1000);
    expect(lastClosedDay(Date.UTC(2026, 10, 1, 0, 1))).toBe(Date.UTC(2026, 9, 31) / 1000);
  });
});
