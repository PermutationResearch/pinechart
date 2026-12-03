// Runs every bundled script against live Binance data through the same
// provider the worker uses. Network-bound, so opt-in: PINECHART_LIVE=1 npm test
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PineTS } from "pinets";
import { toResult, type PineContextLike } from "../src/pine/adapter";
import { PinechartProvider, rewriteVenues } from "../src/pine/provider";

const dir = new URL("../src/pine/library/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".pine"));

describe.skipIf(!process.env.PINECHART_LIVE)("library scripts on live BTCUSDT 1h", () => {
  it.each(files)("%s runs and draws something", async (file) => {
    const raw = (await (await fetch("https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=1000")).json()) as [
      number, string, string, string, string, string, number, string, number, string, string, string,
    ][];
    const bars = raw.map((k) => ({
      openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], closeTime: k[6],
      quoteAssetVolume: +k[7], numberOfTrades: k[8], takerBuyBaseAssetVolume: +k[9], takerBuyQuoteAssetVolume: +k[10], ignore: 0,
    }));
    const provider = new PinechartProvider();
    provider.setMain("BINANCE:BTCUSDT", "60", bars);
    const code = rewriteVenues(readFileSync(new URL(file, dir), "utf8"));
    const ctx = (await new PineTS(provider, "BINANCE:BTCUSDT", "60", bars.length).run(code)) as unknown as PineContextLike;
    const r = toResult(ctx);
    const drawn = r.plots.map((p) => [p.title, p.points.filter((pt) => Number.isFinite(pt.value)).length] as const);
    console.log(file, JSON.stringify({ drawn, markers: r.markers.length, fills: r.fills.length, barColors: r.barColors.length, warnings: r.warnings, missing: provider.missingInputs(), approx: provider.approximations() }));
    expect(r.plots.length + r.markers.length + r.barColors.length).toBeGreaterThan(0);
  }, 60_000);
});
