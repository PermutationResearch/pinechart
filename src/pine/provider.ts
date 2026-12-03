// Market data for PineTS. The chart's own symbol and timeframe come from the
// live bars the worker already holds; `request.security()` on other tickers is
// fetched over REST: Binance spot/perps/open interest/funding/premium,
// Hyperliquid perp candles/funding/premium (crypto, and the xyz: stock perps
// as HYPERLIQUID:xyz:NVDA), Robinhood Chain stock tokens (ROBINHOOD:AAPL, rhtokens.ts),
// Thelma Finance model targets (thelma.ts), Kraken spot and Kraken futures
// open interest (through the core's /proxy, which adds CORS), and
// CRYPTOCAP:TOTAL/TOTAL2/TOTAL3 rebuilt in marketcap.ts. Tickers with no source
// get all-na bars, as TradingView does under `ignore_invalid_symbol`, and are
// reported so the UI can say which inputs are empty and why.

import { BaseProvider, type ISymbolInfo, type Kline } from "pinets";
import { CORE_HTTP } from "../config";
import { capPlan, capSnapshot, combineCap, type CapIndex } from "./marketcap";
import { NotCovered } from "./not-covered";
import { DIRECTORY_DATE, RhTokenFeed } from "./rhtokens";
import { findRow, THELMA_FIELDS, thelmaSnapshot, thelmaValue, type ThelmaField } from "./thelma";

const SPOT = "https://data-api.binance.vision/api/v3/klines";
const USDM = "https://fapi.binance.com";
const COINM = "https://dapi.binance.com";
const HYPERLIQUID = "https://api.hyperliquid.xyz/info";
/** Hyperliquid candle intervals; it serves only the newest ~5,000 candles of each. */
const HL_TF: Record<string, string> = {
  "1": "1m", "3": "3m", "5": "5m", "15": "15m", "30": "30m", "60": "1h", "120": "2h", "240": "4h", D: "1d", W: "1w", M: "1M",
};
const KRAKEN_SPOT = "https://api.kraken.com/0/public/OHLC";
const KRAKEN_OI = "https://futures.kraken.com/api/charts/v1/analytics";
/** Kraken spot OHLC intervals in minutes; it keeps only the newest 720 bars of each. */
const KRAKEN_TF: Record<string, number> = { "1": 1, "5": 5, "15": 15, "30": 30, "60": 60, "240": 240, D: 1440, W: 10080 };
/** Kraken futures analytics intervals, seconds. */
const KRAKEN_OI_SECS = [60, 300, 900, 1800, 3600, 14400, 43200, 86400, 604800];
/** Kraken names Bitcoin XBT and Dogecoin XDG. */
const KRAKEN_BASE: Record<string, string> = { BTC: "XBT", DOGE: "XDG" };

/** Chart interval (seconds) -> PineTS/TradingView timeframe id. */
export const PINE_TF: Record<number, string> = {
  1: "1S", 5: "5S", 15: "15S", 30: "30S", 60: "1", 300: "5", 900: "15",
  3600: "60", 14400: "240", 86400: "D", 604800: "W",
};

const TF_MS: Record<string, number> = {
  "1S": 1e3, "5S": 5e3, "10S": 1e4, "15S": 15e3, "30S": 3e4, "1": 6e4, "3": 18e4, "5": 3e5, "15": 9e5, "30": 18e5,
  "45": 27e5, "60": 36e5, "120": 72e5, "180": 108e5, "240": 144e5, D: 864e5, W: 6048e5, M: 2592e6,
};
const BINANCE_TF: Record<string, string> = {
  "1S": "1s", "1": "1m", "3": "3m", "5": "5m", "15": "15m", "30": "30m", "60": "1h", "120": "2h", "240": "4h", D: "1d", W: "1w", M: "1M",
};
/** openInterestHist periods, finest first. */
const OI_PERIODS: [string, number][] = [
  ["5m", 3e5], ["15m", 9e5], ["30m", 18e5], ["1h", 36e5], ["2h", 72e5], ["4h", 144e5], ["6h", 216e5], ["12h", 432e5], ["1d", 864e5],
];
const QUOTES = ["USDT", "USDC", "FDUSD", "BUSD", "TUSD", "USD", "BTC", "ETH", "BNB", "EUR", "TRY", "BRL", "JPY"];
const CACHE_MS = 15_000;
// Shared by every provider instance (one per run) so concurrent runs reuse fetches.
const cache = new Map<string, { at: number; data: Promise<Kline[]> }>();
/** Ticker -> why it has no data; `expected` when no fix exists (delisted, venue blocks us). */
const missing = new Map<string, { reason: string; expected: boolean }>();
/** Ticker -> how a reconstructed series was built. */
const approximated = new Map<string, string>();
const MAX_IN_FLIGHT = 8;
let inFlight = 0;
const waiting: (() => void)[] = [];
const display = (tickerId: string) => tickerId.toUpperCase().replaceAll(VENUE_SEP, ":");

/**
 * PineTS drops everything before ":" in a request.security() ticker, so
 * BITMEX:XBTUSD and KRAKEN:BTCUSD would arrive as bare symbols and be read as
 * Binance pairs. Scripts are rewritten so venue prefixes in string literals
 * use this separator instead, which survives to the provider.
 */
export const VENUE_SEP = "__";
const VENUES = [
  "BINANCE", "BINANCEUS", "BITMEX", "KRAKEN", "HYPERLIQUID", "COINBASE", "BYBIT", "OKX", "BITSTAMP", "BITFINEX", "DERIBIT", "HUOBI",
  "HTX", "KUCOIN", "GATEIO", "MEXC", "BITGET", "CRYPTOCAP", "CRYPTO", "INDEX", "TVC", "CME", "NASDAQ", "NYSE", "AMEX", "FX", "OANDA",
  "THELMA", "ROBINHOOD",
];
const VENUE_LITERAL = new RegExp(`(["'])(${VENUES.join("|")}):`, "g");
/** Hyperliquid's builder-deployed (HIP-3) markets carry a second prefix: xyz:NVDA. */
const DEX_LITERAL = /(["'])HYPERLIQUID__([a-z][a-z0-9]*):/g;
const VENUE_VALUE = new RegExp(`^(${VENUES.join("|")}):`, "i");
const DEX_VALUE = /^(HYPERLIQUID__[a-z][a-z0-9]*):/i;

export function rewriteVenues(code: string): string {
  return code.replace(VENUE_LITERAL, `$1$2${VENUE_SEP}`).replace(DEX_LITERAL, `$1HYPERLIQUID${VENUE_SEP}$2${VENUE_SEP}`);
}

/** The same rewrite for a ticker typed into a string input, which never passes through the code. */
export function rewriteTicker(value: string): string {
  return value.replace(VENUE_VALUE, `$1${VENUE_SEP}`).replace(DEX_VALUE, `$1${VENUE_SEP}`);
}
const MAX_PAGES = 8;
/**
 * Most bars fetched for one request.security() series. PineTS runs the whole
 * script over the requested series, so a 1h chart asking for "1" (60k minutes
 * over 1,000 bars) would be slow; past this cap the oldest chart bars get na.
 */
export const MAX_SERIES_BARS = 20_000;
const FETCH_CONCURRENCY = 6;

export type Route =
  | { kind: "spot"; symbol: string }
  | { kind: "usdm"; symbol: string }
  | { kind: "coinm"; symbol: string }
  | { kind: "oi-usdm"; symbol: string }
  | { kind: "oi-coinm"; pair: string }
  | { kind: "funding"; market: "usdm" | "coinm"; symbol: string; apr: boolean }
  | { kind: "premium"; symbol: string }
  | { kind: "hl-candles"; coin: string }
  | { kind: "hl-funding"; coin: string; apr: boolean }
  | { kind: "hl-premium"; coin: string }
  | { kind: "kraken-spot"; pair: string }
  | { kind: "kraken-oi"; symbol: string }
  | { kind: "cap"; index: CapIndex }
  | { kind: "thelma"; symbol: string; field: ThelmaField }
  | { kind: "rh-token"; symbol: string }
  | { kind: "none"; reason: string; expected?: boolean };

const baseOf = (sym: string) => {
  const quote = QUOTES.find((q) => sym.endsWith(q) && sym.length > q.length);
  return quote ? { base: sym.slice(0, -quote.length), quote } : { base: sym, quote: "" };
};

/** Where a TradingView-style ticker id can be served from. */
export function route(tickerId: string): Route {
  const id = tickerId.toUpperCase();
  const m = /^([A-Z0-9]+)(?::|__)(.+)$/.exec(id);
  const venue = m ? m[1] : "BINANCE";
  let sym = m ? m[2] : id;
  if (venue === "CRYPTOCAP") {
    if (sym === "TOTAL" || sym === "TOTAL2" || sym === "TOTAL3") return { kind: "cap", index: sym };
    return { kind: "none", reason: `no source for CRYPTOCAP:${sym}` };
  }
  if (venue === "ROBINHOOD") return { kind: "rh-token", symbol: sym };
  if (venue === "THELMA") {
    const m = new RegExp(`^(.+?)(?:\\.(${THELMA_FIELDS.join("|")}))?$`).exec(sym)!;
    return { kind: "thelma", symbol: m[1], field: (m[2] ?? "EXPECTED") as ThelmaField };
  }
  if (venue === "HYPERLIQUID") {
    // HYPERLIQUID:BTC, :BTCUSD, :BTCUSDC.P, … all name the BTC perpetual. A second prefix
    // names a HIP-3 market, taken as written: HYPERLIQUID:xyz:NVDA is the coin "xyz:NVDA".
    const dex = /^([A-Z][A-Z0-9]*)(?::|__)(.+)$/.exec(sym);
    const m = /^(.+?)(\.P_FUNDING_APR|\.P_FUNDING|_PREMIUM|\.P_OI|\.P)?$/.exec(dex ? dex[2] : sym)!;
    const coin = dex ? `${dex[1].toLowerCase()}:${m[1]}` : hyperliquidCoin(baseOf(m[1]).base);
    // Funding and premium are unitless, so a spot coin Hyperliquid lists only as a
    // 1,000-token contract (PEPE -> kPEPE) can use that contract's series. Prices can't.
    const unitless = K_COINS.has(coin) ? `k${coin}` : coin;
    switch (m[2]) {
      case ".P_FUNDING_APR":
        return { kind: "hl-funding", coin: unitless, apr: true };
      case ".P_FUNDING":
        return { kind: "hl-funding", coin: unitless, apr: false };
      case "_PREMIUM":
        return { kind: "hl-premium", coin: unitless };
      case ".P_OI":
        return { kind: "none", reason: "Hyperliquid publishes no open-interest history", expected: true };
      default:
        return { kind: "hl-candles", coin };
    }
  }
  if (venue === "KRAKEN") {
    const oi = sym.endsWith(".P_OI");
    const { base, quote } = baseOf(oi ? sym.slice(0, -5) : sym);
    const k = KRAKEN_BASE[base] ?? base;
    if (oi) return quote === "USD" ? { kind: "kraken-oi", symbol: `PF_${k}USD` } : { kind: "none", reason: `no Kraken perpetual for ${sym}` };
    return { kind: "kraken-spot", pair: `${k}${quote}` };
  }
  if (venue === "BITMEX") {
    return sym.endsWith(".P_OI")
      ? { kind: "none", reason: "BitMEX publishes no open-interest history", expected: true }
      : { kind: "none", reason: "BitMEX blocks this network (HTTP 403)", expected: true };
  }
  if (venue !== "BINANCE") return { kind: "none", reason: `no ${venue} data source` };
  // Binance delisted every BUSD market. Without this check, BUSD tickers would match the COIN-M "USD" suffix.
  if (/BUSD(\.P\w*|PERP|_PREMIUM)?$/.test(sym)) return { kind: "none", reason: "BUSD markets were delisted by Binance", expected: true };
  const funding = /^(.+)\.P_FUNDING(_APR)?$/.exec(sym);
  if (funding) {
    const [, spotName, apr] = funding;
    const base = binanceThousand(spotName);
    if (base.endsWith("USDT") || base.endsWith("USDC")) return { kind: "funding", market: "usdm", symbol: base, apr: Boolean(apr) };
    if (base.endsWith("USD")) return { kind: "funding", market: "coinm", symbol: `${base}_PERP`, apr: Boolean(apr) };
    return { kind: "none", reason: `no perpetual funding for ${base}` };
  }
  if (sym.endsWith("_PREMIUM")) {
    const base = binanceThousand(sym.slice(0, -8));
    return base.endsWith("USDT") || base.endsWith("USDC") ? { kind: "premium", symbol: base } : { kind: "none", reason: `no premium index for ${base}` };
  }
  if (sym.endsWith(".P_OI")) {
    // OI then counts 1,000-token contracts; ratios and % changes are unaffected.
    sym = binanceThousand(sym.slice(0, -5));
    if (sym.endsWith("USDT")) return { kind: "oi-usdm", symbol: sym };
    if (sym.endsWith("USD")) return { kind: "oi-coinm", pair: sym };
    return { kind: "none", reason: `no open interest for ${sym}` };
  }
  const perp = sym.endsWith(".P") ? sym.slice(0, -2) : sym.endsWith("PERP") ? sym.slice(0, -4) : null;
  if (perp) {
    if (perp.endsWith("USDT") || perp.endsWith("USDC")) return { kind: "usdm", symbol: perp };
    if (perp.endsWith("USD")) return { kind: "coinm", symbol: `${perp}_PERP` };
    return { kind: "none", reason: `no perpetual for ${perp}` };
  }
  return { kind: "spot", symbol: sym };
}

/**
 * Hyperliquid names 1,000-token contracts with a lowercase "k" (kPEPE), where
 * Binance writes 1000PEPE; coin names are case-sensitive, and tickers arrive
 * uppercased, so both spellings map to Hyperliquid's.
 */
const K_COINS = new Set(["PEPE", "SHIB", "BONK", "FLOKI", "LUNC", "DOGS", "NEIRO"]);
/** Coins Binance USDⓈ-M lists only as 1,000-token contracts (1000PEPEUSDT). */
const BINANCE_THOUSAND = new Set(["PEPE", "SHIB", "BONK", "FLOKI", "LUNC", "XEC", "SATS", "RATS"]);

/**
 * PEPEUSDT (spot) -> 1000PEPEUSDT (perp) for unitless perp series: funding,
 * premium and open-interest changes. Not for prices, which differ ×1000.
 */
function binanceThousand(symbol: string): string {
  const { base, quote } = baseOf(symbol);
  return BINANCE_THOUSAND.has(base) ? `1000${base}${quote}` : symbol;
}

export function hyperliquidCoin(base: string): string {
  if (base.startsWith("1000") && base.length > 4) return `k${base.slice(4)}`;
  if (base.startsWith("K") && K_COINS.has(base.slice(1))) return `k${base.slice(1)}`;
  return base;
}

export function splitSymbol(tickerId: string): { base: string; quote: string; ticker: string } {
  const r = route(tickerId);
  const ticker = "symbol" in r ? r.symbol.replace(/_PERP$/, "") : "pair" in r ? r.pair : tickerId.split(":").pop()!;
  const quote = QUOTES.find((q) => ticker.endsWith(q) && ticker.length > q.length) ?? "";
  return { base: quote ? ticker.slice(0, -quote.length) : ticker, quote, ticker };
}

type RawKline = [number, string, string, string, string, string, number, string, number, string, string, string];

const toKline = (k: RawKline): Kline => ({
  openTime: k[0],
  open: +k[1],
  high: +k[2],
  low: +k[3],
  close: +k[4],
  volume: +k[5],
  closeTime: k[6],
  quoteAssetVolume: +k[7],
  numberOfTrades: k[8],
  takerBuyBaseAssetVolume: +k[9],
  takerBuyQuoteAssetVolume: +k[10],
  ignore: 0,
});

/** Last value at or before each bar's close, on the `tfMs` grid from `start` to `end`. */
export function sampleOnGrid(points: { t: number; v: number }[], tfMs: number, start: number, end: number): Kline[] {
  const out: Kline[] = [];
  let j = -1;
  for (let open = Math.floor(start / tfMs) * tfMs; open <= end; open += tfMs) {
    const close = open + tfMs - 1;
    while (j + 1 < points.length && points[j + 1].t <= close) j++;
    if (j < 0) continue;
    const v = points[j].v;
    out.push({ openTime: open, open: v, high: v, low: v, close: v, volume: 0, closeTime: close, quoteAssetVolume: 0, numberOfTrades: 0, takerBuyBaseAssetVolume: 0, takerBuyQuoteAssetVolume: 0, ignore: 0 });
  }
  return out;
}

/** Fetch JSON with at most MAX_IN_FLIGHT requests open, so a 25-coin index doesn't burst. */
async function getJson<T>(url: string): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
  inFlight++;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} ${url}: ${(await res.text()).slice(0, 160)}`);
    return (await res.json()) as T;
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}

const rhTokens = new RhTokenFeed(getJson);
const viaCore = (url: string) => `${CORE_HTTP}/proxy?url=${encodeURIComponent(url)}`;
/** Index coins with no Binance USDT pair, by pair, with when that was found. */
const noBinancePair = new Map<string, number>();
const SNAPSHOT_RETRY_MS = 30 * 60_000;

/** Waits after an HTTP 429 from Hyperliquid before each retry; its limit is per IP and per minute. */
export const HL_RETRY_MS = [1_000, 3_000, 9_000];

/** Hyperliquid's info API: POST JSON, shares the in-flight limit with getJson, retries rate limits. */
async function hyperliquid<T>(body: object): Promise<T> {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise<void>((r) => waiting.push(r));
  inFlight++;
  try {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(HYPERLIQUID, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (res.status === 429 && attempt < HL_RETRY_MS.length) {
        await new Promise((r) => setTimeout(r, HL_RETRY_MS[attempt]));
        continue;
      }
      if (!res.ok) throw new Error(`Hyperliquid ${res.status}: ${(await res.text()).slice(0, 160)}`);
      return (await res.json()) as T;
    }
  } finally {
    inFlight--;
    waiting.shift()?.();
  }
}

export class PinechartProvider extends BaseProvider {
  private main?: { tickerId: string; timeframe: string; bars: Kline[] };
  /** Tickers this run asked for besides the chart's own. */
  private requested = new Set<string>();
  /** Wall time with at least one outside series still loading, ms. */
  dataMs = 0;
  private pending = 0;
  private pendingSince = 0;

  constructor() {
    super({ requiresApiKey: false, providerName: "pinechart" });
  }

  /** The chart's own series, served as-is so scripts see the live open bar. */
  setMain(tickerId: string, timeframe: string, bars: Kline[]) {
    this.main = { tickerId: tickerId.toUpperCase(), timeframe, bars };
  }

  protected override getSupportedTimeframes(): Set<string> {
    return new Set(Object.keys(BINANCE_TF));
  }

  override async getMarketData(tickerId: string, timeframe: string, limit?: number, sDate?: number, eDate?: number): Promise<Kline[]> {
    const m = this.main;
    if (m && timeframe === m.timeframe && sameTicker(tickerId, m.tickerId)) return m.bars;
    this.requested.add(display(tickerId));
    if (this.pending++ === 0) this.pendingSince = performance.now();
    try {
      return await super.getMarketData(tickerId, timeframe, limit, sDate, eDate);
    } finally {
      if (--this.pending === 0) this.dataMs += performance.now() - this.pendingSince;
    }
  }

  /** Requested tickers that came back empty, with why and whether a fix exists. */
  missingInputs(): { ticker: string; reason: string; expected: boolean }[] {
    return [...this.requested].flatMap((ticker) => {
      const m = missing.get(ticker);
      return m ? [{ ticker, ...m }] : [];
    });
  }

  /** Requested tickers served from a reconstruction, with how. */
  approximations(): [string, string][] {
    return [...this.requested].flatMap((t) => (approximated.has(t) ? [[t, approximated.get(t)!] as [string, string]] : []));
  }

  protected async _getMarketDataNative(tickerId: string, timeframe: string, limit?: number, sDate?: number, eDate?: number): Promise<Kline[]> {
    const key = `${tickerId}|${timeframe}|${limit}|${sDate ? Math.floor(sDate / 6e4) : ""}`;
    const hit = cache.get(key);
    if (hit && performance.now() - hit.at < CACHE_MS) return hit.data;
    const data = this.fetchSeries(tickerId, timeframe, limit, sDate, eDate);
    cache.set(key, { at: performance.now(), data });
    data.catch(() => cache.delete(key));
    return data;
  }

  async getSymbolInfo(tickerId: string): Promise<ISymbolInfo> {
    const r = route(tickerId);
    // A Hyperliquid chart (HYPERLIQUID:xyz:NVDA) keeps its venue in syminfo.tickerid, written with
    // VENUE_SEP so scripts can build tickers from it (syminfo.tickerid + ".P_FUNDING_APR").
    const hl = r.kind === "hl-candles" ? r.coin : null;
    const { base, quote, ticker } = hl ? { base: hl.split(":").pop()!, quote: "USD", ticker: hl.split(":").pop()! } : splitSymbol(tickerId);
    const prefix = hl ? "HYPERLIQUID" : "BINANCE";
    const tickerid = hl ? `HYPERLIQUID${VENUE_SEP}${hl.replace(":", VENUE_SEP)}` : `BINANCE:${ticker}`;
    return {
      current_contract: "", description: `${base} / ${quote}`, isin: "", main_tickerid: tickerid,
      prefix, root: base, ticker, tickerid, type: hl?.includes(":") ? "stock" : "crypto",
      basecurrency: base, country: "", currency: quote, timezone: "Etc/UTC", employees: 0, industry: "", sector: "",
      shareholders: 0, shares_outstanding_float: 0, shares_outstanding_total: 0, expiration_date: 0, session: "24x7",
      volumetype: r.kind === "spot" ? "base" : "contracts", mincontract: 0, minmove: 1, mintick: 0.01, pointvalue: 1,
      pricescale: 100, recommendations_buy: 0, recommendations_buy_strong: 0, recommendations_date: 0,
      recommendations_hold: 0, recommendations_sell: 0, recommendations_sell_strong: 0, recommendations_total: 0,
      target_price_average: 0, target_price_date: 0, target_price_estimates: 0, target_price_high: 0, target_price_low: 0,
      target_price_median: 0,
    };
  }

  private async fetchSeries(tickerId: string, timeframe: string, limit = 1000, sDate?: number, eDate?: number): Promise<Kline[]> {
    const r = route(tickerId);
    const tfMs = TF_MS[timeframe];
    if (!tfMs) throw new Error(`unsupported timeframe ${timeframe}`);
    const end = eDate ?? Date.now();
    // PineTS can ask for far more than the chart shows (30 days of 1-second bars for a
    // 1s chart); every series, sampled or fetched, keeps at most the newest MAX_SERIES_BARS.
    const start = Math.max(sDate ?? end - tfMs * Math.min(limit, 1000), end - tfMs * MAX_SERIES_BARS);
    const empty = (reason: string, expected = false) => {
      missing.set(display(tickerId), { reason, expected });
      return naGrid(tfMs, start, end);
    };
    if (r.kind === "none") return empty(r.reason, r.expected);
    if (r.kind === "thelma" || r.kind === "rh-token") {
      try {
        return r.kind === "thelma"
          ? await this.thelma(display(tickerId), r.symbol, r.field, tfMs, start, end)
          : await this.rhToken(display(tickerId), r.symbol, timeframe, tfMs, start, end);
      } catch (e) {
        return empty(e instanceof Error ? e.message.replace(/https?:\/\/\S+/, "").trim() : String(e), e instanceof NotCovered);
      }
    }
    if (r.kind === "cap") {
      try {
        return await this.capIndex(display(tickerId), r.index, timeframe, start, end);
      } catch (e) {
        return empty(e instanceof Error ? e.message.replace(/https?:\/\/\S+/, "").trim() : String(e));
      }
    }
    try {
      const bars = await this.fetchRoute(r, timeframe, tfMs, start, end);
      if (!bars.length) return empty("no bars in range");
      missing.delete(display(tickerId));
      return bars;
    } catch (e) {
      return empty(e instanceof Error ? e.message.replace(/https?:\/\/\S+/, "").trim() : String(e));
    }
  }

  private fetchRoute(r: Exclude<Route, { kind: "none" | "cap" | "thelma" | "rh-token" }>, timeframe: string, tfMs: number, start: number, end: number): Promise<Kline[]> {
    switch (r.kind) {
      case "spot":
        return this.klines(`${SPOT}?symbol=${r.symbol}`, timeframe, start, end, 1000);
      case "usdm":
        return this.klines(`${USDM}/fapi/v1/klines?symbol=${r.symbol}`, timeframe, start, end, 1500);
      case "coinm":
        return this.klines(`${COINM}/dapi/v1/klines?symbol=${r.symbol}`, timeframe, start, end, 1500);
      case "oi-usdm":
        return this.openInterest(`${USDM}/futures/data/openInterestHist?symbol=${r.symbol}`, tfMs, start, end);
      case "oi-coinm":
        return this.openInterest(`${COINM}/futures/data/openInterestHist?pair=${r.pair}&contractType=PERPETUAL`, tfMs, start, end);
      case "funding":
        return this.funding(r.market, r.symbol, r.apr, tfMs, start, end);
      case "premium":
        // Binance has no premium klines below 1m: carry 1m closes onto sub-minute bars.
        if (tfMs < 60_000) {
          return this.klines(`${USDM}/fapi/v1/premiumIndexKlines?symbol=${r.symbol}`, "1", start, end, 1500).then((bars) =>
            sampleOnGrid(bars.map((b) => ({ t: b.closeTime, v: b.close })), tfMs, start, end),
          );
        }
        return this.klines(`${USDM}/fapi/v1/premiumIndexKlines?symbol=${r.symbol}`, timeframe, start, end, 1500);
      case "hl-candles":
        return this.hlCandles(r.coin, timeframe, start, end);
      case "hl-funding":
        return this.hlFunding(r.coin, (e) => (r.apr ? (e.rate * 365 * 86_400_000) / Math.max(e.gap, 3_600_000) : e.rate), tfMs, start, end);
      case "hl-premium":
        return this.hlFunding(r.coin, (e) => e.premium, tfMs, start, end);
      case "kraken-spot":
        return this.krakenSpot(r.pair, timeframe);
      case "kraken-oi":
        return this.krakenOpenInterest(r.symbol, tfMs, start, end);
    }
  }

  /**
   * Perpetual funding: each bar carries the latest settled rate (fraction per
   * funding interval), or that rate annualized using the actual time since the
   * previous settlement, since some contracts settle every 4h and others every 8h.
   */
  private async funding(market: "usdm" | "coinm", symbol: string, apr: boolean, tfMs: number, start: number, end: number): Promise<Kline[]> {
    const base = market === "usdm" ? `${USDM}/fapi/v1/fundingRate` : `${COINM}/dapi/v1/fundingRate`;
    // A margin before `start` so the first bar already has the rate in force.
    let from = start - 2 * 86_400_000;
    const events: { t: number; rate: number }[] = [];
    for (let page = 0; page < MAX_PAGES && from <= end; page++) {
      const rows = await getJson<{ fundingTime: number; fundingRate: string }[]>(`${base}?symbol=${symbol}&startTime=${from}&endTime=${end}&limit=1000`);
      events.push(...rows.map((r) => ({ t: r.fundingTime, rate: +r.fundingRate })));
      if (rows.length < 1000) break;
      from = rows[rows.length - 1].fundingTime + 1;
    }
    const YEAR = 365 * 86_400_000;
    const points = events.map((e, i) => {
      const gap = i > 0 ? e.t - events[i - 1].t : 8 * 3_600_000;
      return { t: e.t, v: apr ? (e.rate * YEAR) / Math.max(gap, 3_600_000) : e.rate };
    });
    return sampleOnGrid(points, tfMs, start, end);
  }

  /** Hyperliquid perp candles (newest ~5,000 per interval; older chart bars get na). */
  private async hlCandles(coin: string, timeframe: string, start: number, end: number): Promise<Kline[]> {
    const interval = HL_TF[timeframe];
    if (!interval) throw new Error(`Hyperliquid has no ${timeframe} candles`);
    const rows = await hyperliquid<{ t: number; T: number; o: string; h: string; l: string; c: string; v: string; n: number }[] | null>({
      type: "candleSnapshot",
      req: { coin, interval, startTime: start, endTime: end },
    });
    if (!rows) throw new Error(`Hyperliquid has no perpetual ${coin}`);
    return rows.map((k) => ({
      openTime: k.t, closeTime: k.T, open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v,
      quoteAssetVolume: +k.v * +k.c, numberOfTrades: k.n, takerBuyBaseAssetVolume: 0, takerBuyQuoteAssetVolume: 0, ignore: 0,
    }));
  }

  /**
   * Hyperliquid settles funding hourly; each record also carries the premium.
   * `pick` turns a record into the series value (rate, annualized rate, or premium).
   */
  private async hlFunding(
    coin: string,
    pick: (e: { rate: number; premium: number; gap: number }) => number,
    tfMs: number,
    start: number,
    end: number,
  ): Promise<Kline[]> {
    const records: { time: number; fundingRate: string; premium: string }[] = [];
    let from = start - 2 * 3_600_000;
    for (let page = 0; page < 40 && from <= end; page++) {
      const rows = await hyperliquid<{ time: number; fundingRate: string; premium: string }[] | null>({ type: "fundingHistory", coin, startTime: from, endTime: end });
      if (!rows) throw new Error(`Hyperliquid has no perpetual ${coin}`);
      records.push(...rows);
      if (rows.length < 500) break;
      from = rows[rows.length - 1].time + 1;
    }
    const points = records.map((r, i) => ({
      t: r.time,
      v: pick({ rate: +r.fundingRate, premium: +r.premium, gap: i > 0 ? r.time - records[i - 1].time : 3_600_000 }),
    }));
    return sampleOnGrid(points, tfMs, start, end);
  }

  /** Kraken spot OHLC. Kraken serves only the newest 720 bars per interval; older chart bars get na. */
  private async krakenSpot(pair: string, timeframe: string): Promise<Kline[]> {
    const minutes = KRAKEN_TF[timeframe];
    if (!minutes) throw new Error(`Kraken has no ${timeframe} bars`);
    const body = await getJson<{ error: string[]; result: Record<string, unknown> }>(`${KRAKEN_SPOT}?pair=${pair}&interval=${minutes}`);
    if (body.error?.length) throw new Error(`Kraken: ${body.error.join(", ")}`);
    const rows = Object.entries(body.result).find(([k]) => k !== "last")?.[1] as [number, string, string, string, string, string, string, number][] | undefined;
    const ms = minutes * 60_000;
    return (rows ?? []).map((k) => ({
      openTime: k[0] * 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[6], closeTime: k[0] * 1000 + ms - 1,
      quoteAssetVolume: +k[6] * +k[5], numberOfTrades: k[7], takerBuyBaseAssetVolume: 0, takerBuyQuoteAssetVolume: 0, ignore: 0,
    }));
  }

  /** Kraken futures open interest (OHLC of OI, base units), through the core because Kraken sends no CORS header. */
  private async krakenOpenInterest(symbol: string, tfMs: number, start: number, end: number): Promise<Kline[]> {
    const secs = [...KRAKEN_OI_SECS].reverse().find((s) => s * 1000 <= tfMs) ?? KRAKEN_OI_SECS[0];
    const points: { t: number; v: number }[] = [];
    let since = Math.floor(start / 1000);
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await getJson<{ result: { timestamp: number[]; data: string[][]; more: boolean } }>(
        viaCore(`${KRAKEN_OI}/${symbol}/open-interest?interval=${secs}&since=${since}&to=${Math.floor(end / 1000)}`),
      );
      const { timestamp, data, more } = body.result;
      timestamp.forEach((t, i) => points.push({ t: t * 1000, v: +data[i][3] }));
      if (!more || !timestamp.length) break;
      since = timestamp[timestamp.length - 1] + secs;
    }
    return sampleOnGrid(points, tfMs, start, end);
  }

  /**
   * One Thelma model-target field. Thelma publishes a snapshot per pipeline run and no
   * history, so the value starts once that snapshot existed and earlier bars get na.
   */
  private async thelma(ticker: string, symbol: string, field: ThelmaField, tfMs: number, start: number, end: number): Promise<Kline[]> {
    const snap = await thelmaSnapshot(getJson);
    const row = findRow(snap, symbol);
    if (!row) throw new NotCovered(`not one of Thelma's ${snap.rows.size} model targets`);
    const days = Math.floor((Date.now() - snap.availableAt) / 86_400_000);
    approximated.set(ticker, `Thelma snapshot of ${snap.asOf} (${days} day${days === 1 ? "" : "s"} old), held from then on; na before it, since Thelma publishes no history`);
    missing.delete(ticker);
    return sampleOnGrid([{ t: snap.availableAt, v: thelmaValue(row, field, snap) }], tfMs, start, end);
  }

  /** A Robinhood Chain stock token's DEX price per share; sub-minute charts carry 1m closes. */
  private async rhToken(ticker: string, symbol: string, timeframe: string, tfMs: number, start: number, end: number): Promise<Kline[]> {
    const sub = tfMs < 60_000;
    const { bars, pool, multiplier } = await rhTokens.bars(symbol, sub ? "1" : timeframe, start, end);
    if (!bars.length) throw new Error("no trades in range");
    approximated.set(
      ticker,
      `Robinhood Chain DEX trades in one pool (${pool.dex}, ${pool.address.slice(0, 10)}…, via GeckoTerminal), per share: ` +
        `token price ÷ ${multiplier.toFixed(6)} (Robinhood's multiplier, directory of ${DIRECTORY_DATE})${sub ? "; 1m closes on sub-minute bars" : ""}`,
    );
    missing.delete(ticker);
    return sub ? sampleOnGrid(bars.map((b) => ({ t: b.closeTime, v: b.close })), tfMs, start, end) : bars;
  }

  /** CRYPTOCAP:TOTAL/TOTAL2/TOTAL3 rebuilt from the largest coins (see marketcap.ts). */
  private async capIndex(ticker: string, index: CapIndex, timeframe: string, start: number, end: number): Promise<Kline[]> {
    const snap = await capSnapshot(<T>(url: string) => getJson<T>(viaCore(url)));
    const plan = capPlan(index, snap.coins, snap.total);
    const fetched = await Promise.all(
      plan.tracked.map(async (c) => {
        const pair = `${c.symbol.toUpperCase()}USDT`;
        const known = noBinancePair.get(pair);
        if (known && performance.now() - known < SNAPSHOT_RETRY_MS) return { ...c, bars: [] as Kline[] };
        try {
          return { ...c, bars: await this.klines(`${SPOT}?symbol=${pair}`, timeframe, start, end, 1000) };
        } catch {
          // Not on Binance (or briefly failing): held constant, and not retried for a while.
          noBinancePair.set(pair, performance.now());
          return { ...c, bars: [] as Kline[] };
        }
      }),
    );
    const priced = fetched.filter((c) => c.bars.length);
    const trackedNow = priced.reduce((sum, c) => sum + c.marketCap, 0);
    const constant = plan.liveTotal - trackedNow;
    const bars = combineCap(priced, constant);
    if (!bars.length) throw new Error("no coin prices for the index");
    const pct = (x: number) => `${Math.round((100 * x) / plan.liveTotal)}%`;
    approximated.set(
      ticker,
      `rebuilt: ${priced.length} largest coins (${pct(trackedNow)} of it) move with Binance prices × CoinGecko supply; ` +
        `stablecoins and wrapped tokens (${pct(plan.pegged)}) and smaller coins (${pct(constant - plan.pegged)}) are held at today's value`,
    );
    missing.delete(ticker);
    return bars;
  }

  /**
   * Binance klines for [start, end]. Bars already downloaded for this series are
   * reused: closed bars never change, so a repeat request (a timeframe switch
   * back, a rerun) fetches only the older history it lacks and the bars from the
   * newest held one onward (that one may have been open when fetched).
   */
  private async klines(base: string, timeframe: string, start: number, end: number, pageSize: number): Promise<Kline[]> {
    const interval = BINANCE_TF[timeframe];
    if (!interval) throw new Error(`Binance has no ${timeframe} klines`);
    const tfMs = TF_MS[timeframe];
    const key = `${base}|${interval}`;
    const held = klineStore.get(key);
    const usable = held && performance.now() - held.at < KLINE_KEEP_MS ? held.bars : [];
    const fresh = await Promise.all(missingRanges(usable, start, end, tfMs).map(([a, b]) => this.klinePages(base, interval, tfMs, a, b, pageSize)));
    const bars = mergeKlines(usable, ...fresh).slice(-MAX_SERIES_BARS);
    klineStore.delete(key);
    klineStore.set(key, { bars, at: performance.now() });
    while (klineStore.size > KLINE_SERIES_KEPT) klineStore.delete(klineStore.keys().next().value!);
    const from = Math.floor(start / tfMs) * tfMs;
    return bars.filter((k) => k.openTime >= from && k.openTime <= end);
  }

  /** Newest-first windows over [start, end], fetched in parallel, capped at MAX_SERIES_BARS. */
  private async klinePages(base: string, interval: string, tfMs: number, start: number, end: number, pageSize: number): Promise<Kline[]> {
    const windows = klineWindows(start, end, tfMs, pageSize, MAX_SERIES_BARS);
    const pages: Kline[][] = new Array(windows.length);
    // Newest window first and alone: a symbol that doesn't exist fails on one request, not a parallel burst.
    const page = async (i: number) => {
      const [from, to] = windows[i];
      pages[i] = (await getJson<RawKline[]>(`${base}&interval=${interval}&startTime=${from}&endTime=${to}&limit=${pageSize}`)).map(toKline);
    };
    if (windows.length) await page(0);
    let next = 1;
    const worker = async () => {
      for (let i = next++; i < windows.length; i = next++) await page(i);
    };
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, windows.length) }, worker));
    return mergeKlines(...pages);
  }

  /** Binance keeps 30 days of open-interest history at 5m..1d; sample it onto the requested grid. */
  private async openInterest(base: string, tfMs: number, start: number, end: number): Promise<Kline[]> {
    const [period, periodMs] = [...OI_PERIODS].reverse().find(([, ms]) => ms <= tfMs) ?? OI_PERIODS[0];
    const oldest = Date.now() - 30 * 864e5 + periodMs;
    // This endpoint answers an over-long range with its newest 500 rows, so page backwards.
    const from = Math.max(start, oldest);
    const pages: { t: number; v: number }[][] = [];
    let to = end;
    for (let page = 0; page < MAX_PAGES && to >= from; page++) {
      const rows = await getJson<{ timestamp: number; sumOpenInterest: string }[]>(
        `${base}&period=${period}&startTime=${from}&endTime=${to}&limit=500`,
      );
      if (!rows.length) break;
      pages.unshift(rows.map((r) => ({ t: r.timestamp, v: +r.sumOpenInterest })));
      if (rows.length < 500) break;
      to = rows[0].timestamp - 1;
    }
    return sampleOnGrid(pages.flat(), tfMs, start, end);
  }
}

/**
 * Request windows of at most `pageSize` bars covering [start, end] on the
 * `tfMs` grid, newest first, stopping once `maxBars` are covered. When the
 * range is longer than the cap, the recent end is kept.
 */
/** Downloaded klines per (endpoint with symbol, interval), most recently used last. */
const klineStore = new Map<string, { bars: Kline[]; at: number }>();
/** Held bars are trusted this long; after that the series is fetched afresh. */
const KLINE_KEEP_MS = 30 * 60_000;
/** Series kept (about 20 per TOTAL3 rebuild and timeframe). */
const KLINE_SERIES_KEPT = 64;

/**
 * Ranges still to fetch for [start, end] given the bars held (oldest first):
 * older history before the first held bar, and everything from the last held
 * bar on, since that bar may have been open when fetched.
 */
export function missingRanges(held: Kline[], start: number, end: number, tfMs: number): [number, number][] {
  if (!held.length) return [[start, end]];
  const first = held[0].openTime;
  const last = held[held.length - 1].openTime;
  const out: [number, number][] = [];
  if (Math.floor(start / tfMs) * tfMs < first) out.push([start, first - 1]);
  if (end >= last) out.push([last, end]);
  return out;
}

/** Klines from several fetches, one per open time (later lists win), oldest first. */
export function mergeKlines(...lists: Kline[][]): Kline[] {
  const byTime = new Map<number, Kline>();
  for (const list of lists) for (const k of list) byTime.set(k.openTime, k);
  return [...byTime.values()].sort((a, b) => a.openTime - b.openTime);
}

export function klineWindows(start: number, end: number, tfMs: number, pageSize: number, maxBars: number): [number, number][] {
  const out: [number, number][] = [];
  const first = Math.floor(start / tfMs) * tfMs;
  let to = end;
  let covered = 0;
  while (to >= first && covered < maxBars) {
    const n = Math.min(pageSize, maxBars - covered);
    const from = Math.max(first, Math.floor(to / tfMs) * tfMs - (n - 1) * tfMs);
    out.push([from, to]);
    covered += Math.floor((to - from) / tfMs) + 1;
    to = from - 1;
  }
  return out;
}

/** All-na bars so request.security() yields na instead of PineTS failing on an empty series. */
export function naGrid(tfMs: number, start: number, end: number): Kline[] {
  const out: Kline[] = [];
  for (let open = Math.floor(start / tfMs) * tfMs; open <= end; open += tfMs) {
    out.push({ openTime: open, open: NaN, high: NaN, low: NaN, close: NaN, volume: NaN, closeTime: open + tfMs - 1, quoteAssetVolume: NaN, numberOfTrades: 0, takerBuyBaseAssetVolume: NaN, takerBuyQuoteAssetVolume: NaN, ignore: 0 });
  }
  return out;
}

function sameTicker(a: string, b: string) {
  const norm = (s: string) => {
    const u = s.toUpperCase().replaceAll(VENUE_SEP, ":");
    return u.includes(":") ? u : `BINANCE:${u}`;
  };
  return norm(a) === norm(b);
}
