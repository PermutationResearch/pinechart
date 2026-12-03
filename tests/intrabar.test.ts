import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntrabarSource, pickSubInterval, uncovered, type SubBar } from "../src/orderflow/intrabar";
import { buildProfile } from "../src/orderflow/profile";

describe("finer bars for the profile", () => {
  it("picks the finest interval below the chart's that keeps the view under 10,000 bars", () => {
    expect(pickSubInterval(3600, 3 * 86_400)).toBe(60); // 4,320 one-minute bars
    expect(pickSubInterval(3600, 14 * 86_400)).toBe(300); // 1m would be 20,160
    expect(pickSubInterval(14_400, 200 * 86_400)).toBe(3600);
    expect(pickSubInterval(60, 86_400)).toBeNull(); // nothing finer than 1m here
    expect(pickSubInterval(3600, 500 * 86_400)).toBeNull();
  });

  it("asks only for what isn't held", () => {
    expect(uncovered(null, 0, 100)).toEqual([[0, 100]]);
    expect(uncovered([50, 80], 0, 100)).toEqual([[0, 49], [81, 100]]);
    expect(uncovered([0, 100], 10, 90)).toEqual([]);
    expect(uncovered([200, 300], 0, 100)).toEqual([[0, 100]]);
  });

  it("spreads each finer bar over its own range instead of the whole bar's", () => {
    // A 1h bar 100..110 whose volume all traded near 109-110: two 1m parts there.
    const parts = [
      { high: 110, low: 109, vbuy: 5, vsell: 0 },
      { high: 110, low: 109, vbuy: 0, vsell: 5 },
    ];
    const coarse = buildProfile([{ high: 110, low: 100, vbuy: 5, vsell: 5 }], 1, 0);
    const fine = buildProfile([{ high: 110, low: 100, vbuy: 5, vsell: 5, parts }], 1, 0);
    expect(coarse.size).toBe(10);
    expect([...fine]).toEqual([[109, [5, 5]]]);
  });
});

describe("IntrabarSource", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(10 * 86_400 * 1000));
  });
  afterEach(() => vi.useRealTimers());

  const minutes = (from: number, to: number): SubBar[] => {
    const out: SubBar[] = [];
    for (let t = from; t <= to; t += 60) out.push({ time: t, high: 2, low: 1, vbuy: 1, vsell: 1 });
    return out;
  };

  it("fetches once for repeated asks of the same range, then serves bars inside a held window", async () => {
    const fetcher = vi.fn(async (_s: string, _sub: number, a: number, b: number) => minutes(a, b));
    let updates = 0;
    const src = new IntrabarSource(() => updates++, fetcher);
    const from = 9 * 86_400;
    const to = from + 3 * 3600 - 1;
    // Live trades repaint every 100 ms, longer than the settle time in total.
    for (let i = 0; i < 20; i++) {
      src.want("BTCUSDT", 3600, from, to);
      await vi.advanceTimersByTimeAsync(100);
    }
    // Loaded while the repaints kept coming, not only once they stopped.
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(updates).toBe(1);
    expect(src.inside("BTCUSDT", from + 3600, from + 7200)?.length).toBe(60);
    // Now held: no new fetch.
    src.want("BTCUSDT", 3600, from, to);
    await vi.advanceTimersByTimeAsync(300);
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Outside what's held: no bars, so the profile falls back to the bar's own range.
    expect(src.inside("BTCUSDT", from - 3600, from)).toBeNull();
  });

  it("counts coverage only from the oldest bar the venue returned", async () => {
    // The venue has data only from the second hour on.
    const fetcher = vi.fn(async (_s: string, _sub: number, a: number, b: number) => minutes(a + 3600, b));
    const src = new IntrabarSource(() => {}, fetcher);
    const from = 9 * 86_400;
    src.want("HYPERLIQUID:BTC", 3600, from, from + 3 * 3600 - 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(src.inside("HYPERLIQUID:BTC", from, from + 3600)).toBeNull();
    // Half inside the venue's data is not enough: half the bar's volume would go missing.
    expect(src.inside("HYPERLIQUID:BTC", from + 1800, from + 5400)).toBeNull();
    expect(src.inside("HYPERLIQUID:BTC", from + 3600, from + 7200)?.length).toBe(60);
  });

  it("treats a held window with no finer bars as unknown, not as zero volume", async () => {
    // Bars for the first and third hour only.
    const fetcher = vi.fn(async (_s: string, _sub: number, a: number, b: number) => [...minutes(a, a + 3599), ...minutes(a + 7200, b)]);
    const src = new IntrabarSource(() => {}, fetcher);
    const from = 9 * 86_400;
    src.want("BTCUSDT", 3600, from, from + 3 * 3600 - 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(src.inside("BTCUSDT", from + 3600, from + 7200)).toBeNull();
    expect(src.inside("BTCUSDT", from + 7200, from + 10_800)?.length).toBe(60);
  });
});
