import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Indicator, PineTS, type Kline } from "pinets";
import { toResult, type PineContextLike } from "../src/pine/adapter";
import { PinechartProvider, rewriteVenues } from "../src/pine/provider";
import { minIntervalFor, normalizeSymbol, pineTicker } from "../src/symbols";

describe("normalizeSymbol", () => {
  it("keeps Binance pairs bare and uppercased", () => {
    expect(normalizeSymbol(" btcusdt ")).toBe("BTCUSDT");
    expect(normalizeSymbol("BTC-USDT")).toBeNull();
  });

  it("writes Hyperliquid perps the way the core expects", () => {
    expect(normalizeSymbol("xyz:nvda"), "dex shorthand").toBe("HYPERLIQUID:xyz:NVDA");
    expect(normalizeSymbol("hyperliquid:XYZ:aapl")).toBe("HYPERLIQUID:xyz:AAPL");
    expect(normalizeSymbol("HYPERLIQUID:btc")).toBe("HYPERLIQUID:BTC");
    expect(normalizeSymbol("HYPERLIQUID:kPEPE"), "1,000-token contract").toBe("HYPERLIQUID:kPEPE");
    expect(normalizeSymbol("HYPERLIQUID:xyz:")).toBeNull();
    expect(normalizeSymbol("HYPERLIQUID:a:b:c")).toBeNull();
  });

  it("gives Pine a ticker that survives PineTS's prefix stripping, and limits Hyperliquid to 1m+", () => {
    expect(pineTicker("BTCUSDT")).toBe("BINANCE:BTCUSDT");
    expect(pineTicker("HYPERLIQUID:xyz:NVDA")).toBe("HYPERLIQUID__xyz__NVDA");
    expect(minIntervalFor("HYPERLIQUID:xyz:NVDA")).toBe(60);
    expect(minIntervalFor("BTCUSDT")).toBe(1);
  });
});

describe("indicators on a Hyperliquid stock-perp chart", () => {
  const H = 3_600_000;
  const bars: Kline[] = Array.from({ length: 300 }, (_, i) => ({
    openTime: i * H, closeTime: i * H + H - 1, open: 100, high: 101, low: 99, close: 100, volume: 1, quoteAssetVolume: 0, numberOfTrades: 0, takerBuyBaseAssetVolume: 0, takerBuyQuoteAssetVolume: 0, ignore: 0,
  }));
  /** Records which tickers scripts ask for; serves flat bars so nothing hits the network. */
  class Recorder extends PinechartProvider {
    asked: string[] = [];
    override async getMarketData(t: string, tf: string, l?: number, s?: number, e?: number): Promise<Kline[]> {
      if (t !== pineTicker("HYPERLIQUID:xyz:NVDA")) {
        this.asked.push(t.toUpperCase());
        return bars;
      }
      return super.getMarketData(t, tf, l, s, e);
    }
  }

  it("see the chart's venue and stock in syminfo, and use it when the stock input is blank", async () => {
    const ticker = pineTicker("HYPERLIQUID:xyz:NVDA");
    const p = new Recorder();
    p.setMain(ticker, "60", bars);
    const probe = `//@version=6
indicator("syminfo")
var table t = table.new(position.top_right, 1, 2)
if barstate.islast
    table.cell(t, 0, 0, syminfo.tickerid)
    table.cell(t, 0, 1, syminfo.basecurrency)`;
    const r = toResult((await new PineTS(p, ticker, "60", bars.length).run(probe)) as unknown as PineContextLike);
    expect(r.tables[0].cells.map((row) => row[0]?.text)).toEqual(["HYPERLIQUID__xyz__NVDA", "NVDA"]);

    const code = rewriteVenues(readFileSync(new URL("../src/pine/library/token-perp-gap.pine", import.meta.url), "utf8"));
    await new PineTS(p, ticker, "60", bars.length).run(new Indicator(code, {}));
    expect(p.asked, "blank Stock input follows the chart").toContain("ROBINHOOD__NVDA");
  });
});
