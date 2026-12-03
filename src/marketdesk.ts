// Market Desk's Hyperliquid data for the watchlist: its daily forecast watch
// (bullish and bearish pairs from Real Trading Research, retrieved by Market
// Desk) and the fills behind its "Where to look now" ranking (Hyperliquidated's
// retained tape). Reached through the dev server's /md proxy, since Market Desk
// sends no CORS headers.

const API = "/md/api/hyperliquid";

export interface ForecastPair {
  pair: string;
  coin: string;
  score: number;
}

export interface ForecastWatch {
  source: string;
  list_day_utc: string;
  state: string;
  retrieved_at_ms: number;
  bullish: ForecastPair[];
  bearish: ForecastPair[];
}

export interface TapeFill {
  coin: string;
  side: "buy" | "sell";
  usd: number;
  addr: string;
  bot?: boolean;
}

export interface Tape {
  state: string;
  min_usd?: number;
  rows: TapeFill[];
}

export interface RadarRow {
  coin: string;
  buy: number;
  sell: number;
  count: number;
  wallets: number;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(`${API}/${path}`, { cache: "no-store", signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Market Desk ${res.status}`);
  return res.json() as Promise<T>;
}

export const fetchForecast = () => get<ForecastWatch>("forecast");
export const fetchTape = () => get<Tape>("tape");

/**
 * Market Desk's "Where to look now": fills the source flags as bots left out,
 * grouped by coin, ranked by total buy + sell dollars, top `limit`.
 */
export function rankFills(rows: TapeFill[], limit = 6): RadarRow[] {
  const byCoin = new Map<string, { coin: string; buy: number; sell: number; count: number; wallets: Set<string> }>();
  for (const r of rows) {
    if (r.bot) continue;
    const coin = r.coin.toUpperCase();
    let item = byCoin.get(coin);
    if (!item) byCoin.set(coin, (item = { coin, buy: 0, sell: 0, count: 0, wallets: new Set() }));
    item[r.side] += r.usd;
    item.count++;
    item.wallets.add(r.addr);
  }
  return [...byCoin.values()]
    .sort((a, b) => b.buy + b.sell - (a.buy + a.sell))
    .slice(0, limit)
    .map(({ wallets, ...rest }) => ({ ...rest, wallets: wallets.size }));
}

/** Known chart symbols by their upper-case spelling (Hyperliquid has kPEPE; the source writes KPEPE). */
export const byUpper = (known: Iterable<string>) => new Map([...known].map((s) => [s.toUpperCase(), s]));

/**
 * The chart symbol for a forecast pair, only on an exact match (ignoring
 * case): the Binance USDT pair itself, else a Hyperliquid perp (crypto, then
 * stock) of that coin.
 */
export function chartSymbolFor(p: ForecastPair, known: Map<string, string>): string | undefined {
  // The source writes Hyperliquid's xyz stock perps as XYZ-LLY.
  const dex = /^XYZ-(.+)$/i.exec(p.coin);
  const candidates = dex ? [`HYPERLIQUID:xyz:${dex[1]}`] : [p.pair, `HYPERLIQUID:${p.coin}`, `HYPERLIQUID:xyz:${p.coin}`];
  for (const s of candidates) {
    const hit = known.get(s.toUpperCase());
    if (hit) return hit;
  }
  return undefined;
}

export function fmtUsd(v: number): string {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(1)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${Math.round(v)}`;
}
