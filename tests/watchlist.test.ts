import { describe, expect, it } from "vitest";
import { changePct, fmtPrice, label, searchList } from "../src/watchlist";

describe("watchlist", () => {
  it("shows 24-hour change from the price a day ago", () => {
    expect(changePct({ last: 110, prev: 100 })).toBeCloseTo(10, 12);
    expect(changePct({ last: 95, prev: 100 })).toBeCloseTo(-5, 12);
    expect(changePct({ last: 1, prev: 0 })).toBeNaN();
  });

  it("prints prices with the chart's digits for their size", () => {
    expect(fmtPrice(77500)).toBe("77,500.00");
    expect(fmtPrice(96.13)).toBe("96.130");
    expect(fmtPrice(0.00001234)).toBe("0.00001234");
    expect(fmtPrice(NaN)).toBe("–");
  });

  it("names tickers briefly with their venue", () => {
    expect(label("BTCUSDT")).toEqual({ name: "BTC", tag: "USDT" });
    expect(label("HYPERLIQUID:xyz:NVDA")).toEqual({ name: "xyz:NVDA", tag: "HL" });
    expect(label("HYPERLIQUID:kPEPE")).toEqual({ name: "kPEPE", tag: "HL" });
  });

  it("searches Binance USDT pairs that traded today and live Hyperliquid perps, with volume", () => {
    const all = searchList(
      [
        { symbol: "ETHBTC", quoteVolume: "9", count: 5 },
        { symbol: "SOLUSDT", quoteVolume: "75000000", count: 900 },
        { symbol: "BCCUSDT", quoteVolume: "0", count: 0 },
      ],
      [
        { dex: "", universe: [{ name: "BTC" }, { name: "OLD", isDelisted: true }], ctxs: [{ dayNtlVlm: "2000000000" }, { dayNtlVlm: "1" }] },
        { dex: "xyz", universe: [{ name: "xyz:NVDA" }], ctxs: [{ dayNtlVlm: "55000000" }] },
      ],
    );
    expect(all).toEqual([
      { symbol: "SOLUSDT", name: "SOL", tag: "USDT", venue: "Binance spot", volumeUsd: 75_000_000 },
      { symbol: "HYPERLIQUID:BTC", name: "BTC", tag: "HL", venue: "Hyperliquid perp", volumeUsd: 2_000_000_000 },
      { symbol: "HYPERLIQUID:xyz:NVDA", name: "xyz:NVDA", tag: "HL", venue: "Hyperliquid stock perp", volumeUsd: 55_000_000 },
    ]);
  });
});
