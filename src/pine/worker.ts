// Runs Pine scripts off the main thread. Holds its own copy of the bars so
// each run only ships the script, not the series.

import { Indicator, PineTS, type Kline } from "pinets";
import type { Candle } from "../core";
import { toResult, type PineContextLike } from "./adapter";
import { PINE_TF, PinechartProvider, rewriteTicker, rewriteVenues } from "./provider";
import type { WorkerIn, WorkerOut } from "./protocol";
import { pineTicker } from "../symbols";

/** Each chart's bars and market, by series name. */
interface Series {
  bars: Kline[];
  intervalMs: number;
  tickerId: string;
  timeframe: string;
  gen: number;
}
const series = new Map<string, Series>();

const toKline = (c: Candle, intervalMs: number): Kline => ({
  openTime: c.time * 1000,
  closeTime: c.time * 1000 + intervalMs - 1,
  open: c.open,
  high: c.high,
  low: c.low,
  close: c.close,
  volume: c.vbuy + c.vsell,
  quoteAssetVolume: 0,
  numberOfTrades: 0,
  takerBuyBaseAssetVolume: c.vbuy,
  takerBuyQuoteAssetVolume: 0,
  ignore: 0,
});

const post = (m: WorkerOut) => self.postMessage(m);

self.onmessage = async (ev: MessageEvent<WorkerIn>) => {
  const m = ev.data;
  switch (m.type) {
    case "reset": {
      const intervalMs = m.interval * 1000;
      series.set(m.series, {
        gen: m.gen,
        intervalMs,
        tickerId: pineTicker(m.symbol),
        timeframe: PINE_TF[m.interval] ?? "1",
        bars: m.bars.map((c) => toKline(c, intervalMs)),
      });
      break;
    }
    case "drop":
      series.delete(m.series);
      break;
    case "bar": {
      const s = series.get(m.series);
      if (!s) break;
      const b = toKline(m.bar, s.intervalMs);
      const last = s.bars[s.bars.length - 1];
      if (last && last.openTime === b.openTime) s.bars[s.bars.length - 1] = b;
      else if (!last || b.openTime > last.openTime) s.bars.push(b);
      break;
    }
    case "run": {
      const s = series.get(m.series);
      if (!s || m.gen !== s.gen) return;
      const { tickerId, timeframe, bars } = s;
      const started = performance.now();
      try {
        // Tickers typed into inputs (KRAKEN:BTCUSD, HYPERLIQUID:xyz:NVDA) need the same rewrite as the code.
        const typed = Object.fromEntries(Object.entries(m.inputs).map(([k, v]) => [k, typeof v === "string" ? rewriteTicker(v) : v]));
        const indicator = new Indicator(rewriteVenues(m.code), typed);
        const inputs = indicator.getInputsMeta();
        // A copy: bar messages that arrive while the run awaits must not change its input.
        const provider = new PinechartProvider();
        provider.setMain(tickerId, timeframe, bars.slice());
        const ctx = (await new PineTS(provider, tickerId, timeframe, bars.length).run(indicator)) as unknown as PineContextLike;
        const result = toResult(ctx);
        const missing = provider.missingInputs();
        const fixable = missing.filter((m) => !m.expected);
        if (fixable.length) result.warnings.push(`no data, treated as na: ${fixable.map((m) => `${m.ticker} (${m.reason})`).join(", ")}`);
        // Same reason, one line: e.g. every BUSD market, or BitMEX blocking this network.
        const byReason = new Map<string, string[]>();
        for (const m of missing.filter((m) => m.expected)) byReason.set(m.reason, [...(byReason.get(m.reason) ?? []), m.ticker]);
        for (const [reason, tickers] of byReason) result.notes.push(`${reason}, so ${tickers.join(", ")} ${tickers.length > 1 ? "are" : "is"} na (0 where the script uses nz)`);
        const byHow = new Map<string, string[]>();
        for (const [ticker, how] of provider.approximations()) byHow.set(how, [...(byHow.get(how) ?? []), ticker]);
        for (const [how, tickers] of byHow) result.notes.push(`${tickers.join(", ")} ≈ ${how}`);
        post({ type: "result", key: m.key, series: m.series, gen: m.gen, result, inputs, ms: performance.now() - started, dataMs: provider.dataMs });
      } catch (e) {
        post({ type: "error", key: m.key, series: m.series, gen: m.gen, error: e instanceof Error ? e.message : String(e) });
      }
      break;
    }
  }
};
