import { describe, expect, it } from "vitest";
import { fmtVolume, rankSymbols, type SymbolEntry } from "../src/symbolsearch";

const e = (symbol: string, name: string, volumeUsd: number): SymbolEntry => ({ symbol, name, tag: "", venue: "", volumeUsd });
const all = [
  e("BTCUSDT", "BTC", 500e6),
  e("BTCDOMUSDT", "BTCDOM", 1e6),
  e("WBTCUSDT", "WBTC", 20e6),
  e("HYPERLIQUID:BTC", "BTC", 2e9),
  e("HYPERLIQUID:xyz:NVDA", "xyz:NVDA", 55e6),
  e("NVDAXUSDT", "NVDAX", 1e5),
  e("ETHUSDT", "ETH", 136e6),
];
const syms = (r: SymbolEntry[]) => r.map((x) => x.symbol);

describe("symbol search ranking", () => {
  it("puts exact names first, then starts-with, then contains, busiest first within each", () => {
    expect(syms(rankSymbols(all, "btc", []))).toEqual(["HYPERLIQUID:BTC", "BTCUSDT", "BTCDOMUSDT", "WBTCUSDT"]);
  });

  it("finds a stock perp by its ticker without the dex or venue prefix", () => {
    expect(syms(rankSymbols(all, "nvda", []))).toEqual(["HYPERLIQUID:xyz:NVDA", "NVDAXUSDT"]);
    expect(syms(rankSymbols(all, "HYPERLIQUID:xyz:NV", []))).toEqual(["HYPERLIQUID:xyz:NVDA"]);
  });

  it("prefers your watchlist among equal matches", () => {
    expect(syms(rankSymbols(all, "btc", ["BTCUSDT"])).slice(0, 2)).toEqual(["BTCUSDT", "HYPERLIQUID:BTC"]);
  });

  it("shows the watchlist then the busiest markets when nothing is typed", () => {
    expect(syms(rankSymbols(all, "", ["ETHUSDT"], 3))).toEqual(["ETHUSDT", "HYPERLIQUID:BTC", "BTCUSDT"]);
  });

  it("prints volume briefly", () => {
    expect([fmtVolume(2.1e9), fmtVolume(136e6), fmtVolume(5.5e6), fmtVolume(42_000), fmtVolume(0)]).toEqual(["$2.1B", "$136M", "$5.5M", "$42K", ""]);
  });
});
