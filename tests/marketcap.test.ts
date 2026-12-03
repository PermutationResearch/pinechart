import { describe, expect, it, vi } from "vitest";
import type { Kline } from "pinets";
import { capPlan, capSnapshot, combineCap } from "../src/pine/marketcap";

const coins = [
  { symbol: "btc", price: 100, marketCap: 1000 },
  { symbol: "eth", price: 10, marketCap: 300 },
  { symbol: "usdt", price: 1, marketCap: 150 },
  { symbol: "sol", price: 5, marketCap: 100 },
  { symbol: "steth", price: 10, marketCap: 50 },
  { symbol: "xrp", price: 2, marketCap: 80 },
];

describe("capPlan", () => {
  it("excludes BTC/ETH for TOTAL3, holds pegged and wrapped tokens constant", () => {
    const p = capPlan("TOTAL3", coins, 1800);
    expect(p.liveTotal).toBe(500);
    expect(p.pegged, "usdt + steth").toBe(200);
    expect(p.tracked.map((c) => c.symbol)).toEqual(["sol", "xrp"]);
    expect(p.tracked[0].supply).toBe(20);
  });

  it("keeps ETH in TOTAL2 and everything in TOTAL", () => {
    expect(capPlan("TOTAL2", coins, 1800).tracked.map((c) => c.symbol)).toEqual(["eth", "sol", "xrp"]);
    expect(capPlan("TOTAL", coins, 1800).liveTotal).toBe(1800);
  });
});

const k = (t: number, c: number): Kline => ({
  openTime: t, closeTime: t + 59, open: c, high: c, low: c, close: c, volume: 0,
  quoteAssetVolume: 1, numberOfTrades: 0, takerBuyBaseAssetVolume: 0, takerBuyQuoteAssetVolume: 0, ignore: 0,
});

describe("combineCap", () => {
  it("sums supply × price plus the constant, filling a coin's missing bars from its nearest bar", () => {
    const out = combineCap(
      [
        { supply: 2, bars: [k(0, 10), k(60, 11), k(120, 12)] },
        { supply: 10, bars: [k(60, 1)] }, // listed later
      ],
      100,
    );
    expect(out.map((b) => b.openTime)).toEqual([0, 60, 120]);
    expect(out.map((b) => b.close)).toEqual([2 * 10 + 10 * 1 + 100, 2 * 11 + 10 + 100, 2 * 12 + 10 + 100]);
  });

  it("matches the live total on the last bar when calibrated to it", () => {
    const p = capPlan("TOTAL3", coins, 1800);
    const series = p.tracked.map((c) => ({ ...c, bars: [k(0, c.marketCap / c.supply)] }));
    const constant = p.liveTotal - series.reduce((s, c) => s + c.marketCap, 0);
    expect(combineCap(series, constant).at(-1)!.close).toBeCloseTo(p.liveTotal);
  });
});

describe("capSnapshot", () => {
  it("serves the last good snapshot when CoinGecko rate-limits, and retries after 5 minutes", async () => {
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(24 * 3600_000); // past any snapshot cached by other tests
      const good = <T>(url: string) =>
        Promise.resolve((url.includes("/global") ? { data: { total_market_cap: { usd: 42 } } } : [{ symbol: "SOL", current_price: 5, market_cap: 100 }]) as T);
      let limitedCalls = 0;
      const limited = <T>(_url: string): Promise<T> => {
        limitedCalls++;
        return Promise.reject(new Error("429"));
      };

      expect((await capSnapshot(good)).total).toBe(42);
      vi.advanceTimersByTime(31 * 60_000); // snapshot expired
      expect((await capSnapshot(limited)).coins[0].symbol).toBe("sol");
      const calls = limitedCalls;
      vi.advanceTimersByTime(60_000);
      await capSnapshot(limited);
      expect(limitedCalls, "no refetch inside the retry window").toBe(calls);
      vi.advanceTimersByTime(5 * 60_000);
      await capSnapshot(limited);
      expect(limitedCalls, "refetch after the retry window").toBeGreaterThan(calls);
    } finally {
      vi.useRealTimers();
    }
  });
});
