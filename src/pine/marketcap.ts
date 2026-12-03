// CRYPTOCAP:TOTAL / TOTAL2 / TOTAL3 rebuilt from free data. TradingView's
// indexes have no free history, so the index is the sum of
// supply × Binance price for the largest coins in it, plus the rest of the
// market held constant. That constant is calibrated so the latest value
// equals CoinGecko's live total. Moves come from the tracked coins, which are
// most of the index's variance.

import type { Kline } from "pinets";

export type CapIndex = "TOTAL" | "TOTAL2" | "TOTAL3";

export interface CoinCap {
  symbol: string;
  price: number;
  marketCap: number;
}

export interface CapPlan {
  tracked: { symbol: string; supply: number; marketCap: number }[];
  /** Live index value the result is calibrated to. */
  liveTotal: number;
  /** Stablecoins and wrapped/staked tokens in the index: flat by nature. */
  pegged: number;
}

/** Coins tracked by price; everything else in the index is held constant. */
export const TRACKED_COINS = 25;

/** Tokens whose value mirrors another asset or a fiat peg; held constant. */
const PEGGED = new Set([
  "usdt", "usdc", "dai", "fdusd", "tusd", "usde", "usds", "pyusd", "usdd", "usd1", "busd", "frax", "gusd", "usdp", "rlusd", "susde",
  "steth", "wsteth", "weth", "wbtc", "cbbtc", "weeth", "wbeth", "reth", "meth", "bsc-usd", "lbtc", "solvbtc", "bnsol", "jitosol", "msol",
]);

export function capPlan(index: CapIndex, coins: CoinCap[], totalMarketCap: number): CapPlan {
  const mcap = (s: string) => coins.find((c) => c.symbol === s)?.marketCap ?? 0;
  const excluded = new Set(index === "TOTAL3" ? ["btc", "eth"] : index === "TOTAL2" ? ["btc"] : []);
  const liveTotal = totalMarketCap - [...excluded].reduce((sum, s) => sum + mcap(s), 0);
  const isPegged = (c: CoinCap) => PEGGED.has(c.symbol) || Math.abs(c.price - 1) <= 0.03;
  const members = coins.filter((c) => !excluded.has(c.symbol) && c.price > 0 && c.marketCap > 0);
  const pegged = members.filter(isPegged).reduce((sum, c) => sum + c.marketCap, 0);
  const tracked = members
    .filter((c) => !isPegged(c))
    .slice(0, TRACKED_COINS)
    .map((c) => ({ symbol: c.symbol, supply: c.marketCap / c.price, marketCap: c.marketCap }));
  return { tracked, liveTotal, pegged };
}

/**
 * Sum supply × OHLC across coins on the union of their bar times. A coin with
 * no bar at a time contributes its nearest bar (previous, else next), so
 * listings and gaps don't make the index jump. `constant` is added to every bar.
 */
export function combineCap(series: { supply: number; bars: Kline[] }[], constant: number): Kline[] {
  const times = [...new Set(series.flatMap((s) => s.bars.map((b) => b.openTime)))].sort((a, b) => a - b);
  if (!times.length) return [];
  const out = times.map((t, i): Kline => ({
    openTime: t,
    closeTime: (times[i + 1] ?? t + (t - (times[i - 1] ?? t - 60_000))) - 1,
    open: constant, high: constant, low: constant, close: constant,
    volume: 0, quoteAssetVolume: 0, numberOfTrades: 0, takerBuyBaseAssetVolume: 0, takerBuyQuoteAssetVolume: 0, ignore: 0,
  }));
  for (const { supply, bars } of series) {
    if (!bars.length) continue;
    let j = 0;
    for (let i = 0; i < times.length; i++) {
      while (j + 1 < bars.length && bars[j + 1].openTime <= times[i]) j++;
      const b = bars[j];
      out[i].open += supply * b.open;
      out[i].high += supply * b.high;
      out[i].low += supply * b.low;
      out[i].close += supply * b.close;
      out[i].volume += b.quoteAssetVolume;
    }
  }
  return out;
}

// Fetched through the core's /proxy (see provider.ts), which caches them for
// 30 minutes for every worker and serves the last good copy when CoinGecko
// rate-limits.
export const MARKETS = "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1";
export const GLOBAL = "https://api.coingecko.com/api/v3/global";
const SNAPSHOT_MS = 30 * 60_000;
const RETRY_MS = 5 * 60_000;
let snapshot: { at: number; data: Promise<{ coins: CoinCap[]; total: number }> } | undefined;
let lastGood: { coins: CoinCap[]; total: number } | undefined;

/**
 * CoinGecko's free API: current caps only, so one snapshot serves 30 minutes.
 * It rate-limits (HTTP 429) readily; a failed refresh keeps serving the last
 * good snapshot and tries again after 5 minutes.
 */
export function capSnapshot(getJson: <T>(url: string) => Promise<T>): Promise<{ coins: CoinCap[]; total: number }> {
  if (snapshot && performance.now() - snapshot.at < SNAPSHOT_MS) return snapshot.data;
  const data = (async () => {
    const [markets, global] = await Promise.all([
      getJson<{ symbol: string; current_price: number; market_cap: number }[]>(MARKETS),
      getJson<{ data: { total_market_cap: { usd: number } } }>(GLOBAL),
    ]);
    lastGood = {
      coins: markets.map((m) => ({ symbol: m.symbol.toLowerCase(), price: m.current_price, marketCap: m.market_cap })),
      total: global.data.total_market_cap.usd,
    };
    return lastGood;
  })().catch((e) => {
    // Retry sooner than a full snapshot period, without refetching on every run.
    const retry = lastGood ? Promise.resolve(lastGood) : Promise.reject(e);
    retry.catch(() => {}); // observed by later callers; not an unhandled rejection
    snapshot = { at: performance.now() - SNAPSHOT_MS + RETRY_MS, data: retry };
    if (lastGood) return lastGood;
    throw e;
  });
  snapshot = { at: performance.now(), data };
  return data;
}
