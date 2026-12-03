import { describe, expect, it } from "vitest";
import { flowSeries, updateFlow, type FlowBar } from "../src/orderflow/delta";

const H = 3600;
const bar = (time: number, vbuy: number, vsell: number, count = 1): FlowBar => ({ time, vbuy, vsell, count });

describe("delta, CVD and trade count", () => {
  it("takes delta as buy minus sell and carries CVD within the UTC day", () => {
    const day1 = 86_400 * 20_000;
    const pts = flowSeries([bar(day1 + 22 * H, 5, 2, 7), bar(day1 + 23 * H, 1, 4, 3), bar(day1 + 24 * H, 2, 1, 9)], "day");
    expect(pts.map((p) => [p.delta, p.cvd, p.count])).toEqual([
      [3, 3, 7],
      [-3, 0, 3],
      // A new UTC day starts from zero.
      [1, 1, 9],
    ]);
  });

  it("restarts weekly on Monday, or never", () => {
    // 2026-10-25 is a Sunday, 2026-10-26 a Monday.
    const sun = Date.UTC(2026, 9, 25, 12) / 1000;
    const bars = [bar(sun, 2, 0), bar(sun + 6 * H, 0, 1), bar(sun + 24 * H, 4, 0)];
    expect(flowSeries(bars, "week").map((p) => p.cvd)).toEqual([2, 1, 4]);
    expect(flowSeries(bars, "none").map((p) => p.cvd)).toEqual([2, 1, 5]);
    expect(flowSeries(bars, "day").map((p) => p.cvd)).toEqual([2, 1, 4]);
  });

  it("updates the open bar in place and appends a new one, matching a full recompute", () => {
    const bars = [bar(0, 1, 0), bar(60, 0, 2), bar(120, 3, 1)];
    const pts = flowSeries(bars.slice(0, 2), "none");
    // The open bar at 60 grows, then 120 opens.
    expect(updateFlow(pts, bar(60, 1, 2), "none")).toEqual({ time: 60, delta: -1, cvd: 0, count: 1 });
    updateFlow(pts, bars[2], "none");
    expect(pts).toEqual(flowSeries([bars[0], bar(60, 1, 2), bars[2]], "none"));
  });
});
