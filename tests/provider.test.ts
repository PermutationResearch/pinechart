import { describe, expect, it } from "vitest";
import { klineWindows, naGrid, rewriteTicker, rewriteVenues, route, sampleOnGrid, splitSymbol } from "../src/pine/provider";

describe("route", () => {
  it("maps TradingView-style Binance tickers to the right market", () => {
    expect(route("BINANCE:BTCUSDT")).toEqual({ kind: "spot", symbol: "BTCUSDT" });
    expect(route("ethusdt")).toEqual({ kind: "spot", symbol: "ETHUSDT" });
    expect(route("BINANCE:BTCUSDT.P")).toEqual({ kind: "usdm", symbol: "BTCUSDT" });
    expect(route("BINANCE:BTCUSDTPERP")).toEqual({ kind: "usdm", symbol: "BTCUSDT" });
    expect(route("BINANCE:BTCUSD.P")).toEqual({ kind: "coinm", symbol: "BTCUSD_PERP" });
    expect(route("BINANCE:BTCUSDT.P_OI")).toEqual({ kind: "oi-usdm", symbol: "BTCUSDT" });
    expect(route("BINANCE:BTCUSD.P_OI")).toEqual({ kind: "oi-coinm", pair: "BTCUSD" });
  });

  it("routes Hyperliquid perps, funding and premium, however the coin is written", () => {
    expect(route("HYPERLIQUID:BTC")).toEqual({ kind: "hl-candles", coin: "BTC" });
    expect(route("HYPERLIQUID:BTCUSDC.P")).toEqual({ kind: "hl-candles", coin: "BTC" });
    expect(route("HYPERLIQUID__ETHUSD")).toEqual({ kind: "hl-candles", coin: "ETH" });
    expect(route("HYPERLIQUID:SOL.P_FUNDING_APR")).toEqual({ kind: "hl-funding", coin: "SOL", apr: true });
    expect(route("HYPERLIQUID:BTCUSD.P_FUNDING")).toEqual({ kind: "hl-funding", coin: "BTC", apr: false });
    expect(route("HYPERLIQUID:BTC_PREMIUM")).toEqual({ kind: "hl-premium", coin: "BTC" });
    expect(route("HYPERLIQUID:BTC.P_OI")).toMatchObject({ kind: "none", expected: true });
    expect(route("HYPERLIQUID:1000PEPEUSDT.P_FUNDING_APR"), "Binance 1000X spelling").toEqual({ kind: "hl-funding", coin: "kPEPE", apr: true });
    expect(route("HYPERLIQUID:kPEPE"), "Hyperliquid spelling survives uppercasing").toEqual({ kind: "hl-candles", coin: "kPEPE" });
    expect(route("HYPERLIQUID:KAS"), "a coin that merely starts with K").toEqual({ kind: "hl-candles", coin: "KAS" });
    expect(route("HYPERLIQUID:PEPE.P_FUNDING_APR"), "spot PEPE funding uses kPEPE (unitless)").toEqual({ kind: "hl-funding", coin: "kPEPE", apr: true });
    expect(route("HYPERLIQUID:PEPE"), "but not its prices").toEqual({ kind: "hl-candles", coin: "PEPE" });
    expect(rewriteVenues(`x = "HYPERLIQUID:" + syminfo.basecurrency`)).toContain(`"HYPERLIQUID__"`);
  });

  it("routes perpetual funding and the premium index", () => {
    expect(route("BINANCE:BTCUSDT.P_FUNDING")).toEqual({ kind: "funding", market: "usdm", symbol: "BTCUSDT", apr: false });
    expect(route("BTCUSDT.P_FUNDING_APR")).toEqual({ kind: "funding", market: "usdm", symbol: "BTCUSDT", apr: true });
    expect(route("BINANCE:BTCUSD.P_FUNDING_APR")).toEqual({ kind: "funding", market: "coinm", symbol: "BTCUSD_PERP", apr: true });
    expect(route("BINANCE:ETHUSDT_PREMIUM")).toEqual({ kind: "premium", symbol: "ETHUSDT" });
    expect(route("BINANCE:BTCBUSD.P_FUNDING").kind).toBe("none");
    expect(route("BINANCE:PEPEUSDT.P_FUNDING_APR"), "spot name maps to the 1000-token perp").toEqual({ kind: "funding", market: "usdm", symbol: "1000PEPEUSDT", apr: true });
    expect(route("BINANCE:PEPEUSDT_PREMIUM")).toEqual({ kind: "premium", symbol: "1000PEPEUSDT" });
    expect(route("BINANCE:PEPEUSDT.P_OI")).toEqual({ kind: "oi-usdm", symbol: "1000PEPEUSDT" });
    expect(route("BINANCE:PEPEUSDT.P"), "prices keep the real contract name").toEqual({ kind: "usdm", symbol: "PEPEUSDT" });
  });

  it("routes Kraken spot, Kraken open interest and the market-cap indexes", () => {
    expect(route("KRAKEN:BTCUSD")).toEqual({ kind: "kraken-spot", pair: "XBTUSD" });
    expect(route("KRAKEN__ETHUSD")).toEqual({ kind: "kraken-spot", pair: "ETHUSD" });
    expect(route("KRAKEN:BTCUSD.P_OI")).toEqual({ kind: "kraken-oi", symbol: "PF_XBTUSD" });
    expect(route("CRYPTOCAP:TOTAL3")).toEqual({ kind: "cap", index: "TOTAL3" });
  });

  it("refuses venues and contracts it has no source for, flagging the unfixable ones", () => {
    expect(route("BITMEX:XBTUSD")).toMatchObject({ kind: "none", expected: true });
    expect(route("BITMEX:XBTUSD.P_OI")).toMatchObject({ kind: "none", expected: true });
    expect(route("BINANCE:BTCBUSD")).toMatchObject({ kind: "none", expected: true });
    expect(route("CRYPTOCAP:BTC.D").kind).toBe("none");
    expect(route("BINANCE:BTCBUSD.P_OI").kind).toBe("none");
    expect(route("BINANCE:BTCBUSD.P").kind).toBe("none");
  });
});

describe("splitSymbol", () => {
  it("finds base and quote currencies", () => {
    expect(splitSymbol("BINANCE:BTCUSDT")).toMatchObject({ base: "BTC", quote: "USDT" });
    expect(splitSymbol("BINANCE:ETHBTC")).toMatchObject({ base: "ETH", quote: "BTC" });
    expect(splitSymbol("BINANCE:BTCUSD.P_OI")).toMatchObject({ base: "BTC", quote: "USD" });
  });
});

describe("sampleOnGrid", () => {
  const pts = [
    { t: 0, v: 1 },
    { t: 300_000, v: 2 },
    { t: 600_000, v: 3 },
  ];

  it("forward-fills coarse samples onto a finer grid", () => {
    const bars = sampleOnGrid(pts, 60_000, 0, 659_999);
    expect(bars.map((b) => b.close)).toEqual([1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3]);
  });

  it("takes the last sample inside each coarser bar", () => {
    const bars = sampleOnGrid(pts, 900_000, 0, 900_000);
    expect(bars.map((b) => [b.openTime, b.close])).toEqual([
      [0, 3],
      [900_000, 3],
    ]);
  });

  it("emits nothing before the first sample", () => {
    expect(sampleOnGrid([{ t: 120_000, v: 5 }], 60_000, 0, 120_000).map((b) => b.openTime)).toEqual([120_000]);
  });
});

describe("Hyperliquid stock perps and Thelma tickers", () => {
  it("routes HIP-3 markets by their exact coin name, however the ticker reached the provider", () => {
    expect(route("HYPERLIQUID:xyz:NVDA")).toEqual({ kind: "hl-candles", coin: "xyz:NVDA" });
    expect(route("HYPERLIQUID__xyz__NVDA.P_FUNDING_APR")).toEqual({ kind: "hl-funding", coin: "xyz:NVDA", apr: true });
    expect(route("HYPERLIQUID__XYZ__GOOGL_PREMIUM")).toEqual({ kind: "hl-premium", coin: "xyz:GOOGL" });
    expect(route("HYPERLIQUID:xyz:USDJPY"), "no quote stripping inside a HIP-3 market").toEqual({ kind: "hl-candles", coin: "xyz:USDJPY" });
    expect(route("HYPERLIQUID:xyz:NVDA.P_OI")).toMatchObject({ kind: "none", expected: true });
  });

  it("keeps both prefixes when a script builds the ticker from a literal", () => {
    expect(rewriteVenues(`p = "HYPERLIQUID:xyz:" + s`)).toContain(`"HYPERLIQUID__xyz__"`);
    expect(rewriteVenues(`p = "HYPERLIQUID:" + s`)).toContain(`"HYPERLIQUID__"`);
  });

  it("rewrites tickers typed into inputs, and leaves other text alone", () => {
    expect(rewriteTicker("HYPERLIQUID:xyz:NVDA")).toBe("HYPERLIQUID__xyz__NVDA");
    expect(rewriteTicker("kraken:BTCUSD")).toBe("kraken__BTCUSD");
    expect(rewriteTicker("BINANCE:ETHUSDT")).toBe("BINANCE__ETHUSDT");
    expect(rewriteTicker("Crowding score (−20…+20)")).toBe("Crowding score (−20…+20)");
    expect(rewriteTicker("Ratio: A / B")).toBe("Ratio: A / B");
  });

  it("routes THELMA tickers to a model field, expected return by default", () => {
    expect(route("THELMA:NVDA")).toEqual({ kind: "thelma", symbol: "NVDA", field: "EXPECTED" });
    expect(route("THELMA__MSFT.SIZING")).toEqual({ kind: "thelma", symbol: "MSFT", field: "SIZING" });
    expect(route("THELMA:BRK.B.COMPANY"), "a dot inside the symbol").toEqual({ kind: "thelma", symbol: "BRK.B", field: "COMPANY" });
  });
});

describe("rewriteVenues", () => {
  it("keeps venue prefixes in string literals past PineTS's prefix stripping", () => {
    const src = `a = 'BITMEX:' + mex + 'USD'\nb = request.security("CRYPTOCAP:TOTAL3", "60", close)\nc = input.color(color.red, "Colors: Bull")`;
    const out = rewriteVenues(src);
    expect(out).toContain(`'BITMEX__'`);
    expect(out).toContain(`"CRYPTOCAP__TOTAL3"`);
    expect(out).toContain(`"Colors: Bull"`);
    expect(route("BITMEX__XBTUSD").kind).toBe("none");
    expect(route("BINANCE__BTCUSDT.P")).toEqual({ kind: "usdm", symbol: "BTCUSDT" });
  });
});

describe("naGrid", () => {
  it("covers the requested range with na bars on the timeframe grid", () => {
    const g = naGrid(60_000, 30_000, 180_000);
    expect(g.map((b) => b.openTime)).toEqual([0, 60_000, 120_000, 180_000]);
    expect(Number.isNaN(g[0].close)).toBe(true);
  });
});

describe("klineWindows", () => {
  const MIN = 60_000;

  it("covers a short range in one window", () => {
    expect(klineWindows(0, 99 * MIN + 59_999, MIN, 1000, 20_000)).toEqual([[0, 99 * MIN + 59_999]]);
  });

  it("tiles a long range newest-first with no gaps or overlaps", () => {
    const end = 2500 * MIN - 1;
    const w = klineWindows(0, end, MIN, 1000, 20_000);
    expect(w).toEqual([
      [1500 * MIN, end],
      [500 * MIN, 1500 * MIN - 1],
      [0, 500 * MIN - 1],
    ]);
  });

  it("keeps the most recent bars when the range exceeds the cap", () => {
    const end = 100_000 * MIN - 1;
    const w = klineWindows(0, end, MIN, 1000, 2500);
    expect(w[0][1]).toBe(end);
    expect(w.at(-1)![0]).toBe((100_000 - 2500) * MIN);
    const bars = w.reduce((n, [a, b]) => n + Math.floor((b - a) / MIN) + 1, 0);
    expect(bars).toBe(2500);
  });
});

describe("PinechartProvider series size", () => {
  it("never builds more than MAX_SERIES_BARS bars, however long the requested span", async () => {
    const { PinechartProvider, MAX_SERIES_BARS } = await import("../src/pine/provider");
    const p = new PinechartProvider();
    // BITMEX has no source here, so this exercises the na-grid path without the network.
    const end = Date.UTC(2026, 9, 30);
    const bars = await p.getMarketData("BITMEX__XBTUSD", "1S", undefined, end - 30 * 86_400_000, end);
    expect(bars.length).toBeLessThanOrEqual(MAX_SERIES_BARS + 1);
    expect(bars.at(-1)!.openTime).toBe(end);
  });
});
