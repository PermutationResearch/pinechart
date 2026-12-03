import { describe, expect, it } from "vitest";
import { byUpper, chartSymbolFor, fmtUsd, rankFills, type TapeFill } from "../src/marketdesk";

const fill = (coin: string, side: "buy" | "sell", usd: number, addr: string, bot = false): TapeFill => ({ coin, side, usd, addr, bot });

describe("Market Desk in the watchlist", () => {
  it("ranks coins by total fill dollars, bots left out, as Market Desk's radar does", () => {
    const rows = [
      fill("BTC", "buy", 3e6, "a"), fill("btc", "sell", 2.2e6, "b"), fill("BTC", "buy", 1, "a"),
      fill("HYPE", "sell", 1.8e6, "c"),
      fill("SOL", "buy", 9e9, "bot", true),
      fill("ETH", "buy", 3e5, "d"),
    ];
    expect(rankFills(rows)).toEqual([
      { coin: "BTC", buy: 3e6 + 1, sell: 2.2e6, count: 3, wallets: 2 },
      { coin: "HYPE", buy: 0, sell: 1.8e6, count: 1, wallets: 1 },
      { coin: "ETH", buy: 3e5, sell: 0, count: 1, wallets: 1 },
    ]);
    expect(rankFills(rows, 1).map((r) => r.coin)).toEqual(["BTC"]);
  });

  it("links a forecast pair only to a market pinechart can chart, exact matches only", () => {
    const known = byUpper(["BTCUSDT", "HYPERLIQUID:HYPE", "HYPERLIQUID:xyz:XOM", "HYPERLIQUID:kPEPE"]);
    expect(chartSymbolFor({ pair: "BTCUSDT", coin: "BTC", score: 3 }, known)).toBe("BTCUSDT");
    expect(chartSymbolFor({ pair: "HYPEUSDT", coin: "HYPE", score: 1 }, known)).toBe("HYPERLIQUID:HYPE");
    expect(chartSymbolFor({ pair: "XOMUSDT", coin: "XOM", score: 20 }, known)).toBe("HYPERLIQUID:xyz:XOM");
    // The source writes Hyperliquid's xyz stock perps as XYZ-<ticker>.
    expect(chartSymbolFor({ pair: "XYZ-XOMUSDT", coin: "XYZ-XOM", score: 20 }, known)).toBe("HYPERLIQUID:xyz:XOM");
    // The source writes KPEPE; Hyperliquid's coin is kPEPE.
    expect(chartSymbolFor({ pair: "KPEPEUSDT", coin: "KPEPE", score: 20 }, known)).toBe("HYPERLIQUID:kPEPE");
    // Binance lists Baby Doge under another name: no exact match, no link.
    expect(chartSymbolFor({ pair: "1000000BABYDOGEUSDT", coin: "1000000BABYDOGE", score: -20 }, known)).toBeUndefined();
  });

  it("prints dollar totals briefly", () => {
    expect([fmtUsd(5.2e6), fmtUsd(662_100), fmtUsd(950), fmtUsd(2.4e9)]).toEqual(["$5.2M", "$662.1K", "$950", "$2.4B"]);
  });
});
