// Chart symbols, mirroring core/src/market.rs: Binance spot pairs are bare
// (BTCUSDT); Hyperliquid perps carry a prefix and keep Hyperliquid's coin case
// (HYPERLIQUID:BTC, HYPERLIQUID:kPEPE, HYPERLIQUID:xyz:NVDA). "xyz:NVDA" alone
// is short for the Hyperliquid stock perp.

const HL = "HYPERLIQUID:";

/** The canonical symbol, or null when it is not one the core can chart. */
export function normalizeSymbol(input: string): string | null {
  let s = input.trim();
  if (/^[a-z][a-z0-9]{0,9}:/i.test(s) && !s.toUpperCase().startsWith(HL)) s = HL + s;
  if (s.toUpperCase().startsWith(HL)) {
    const rest = s.slice(HL.length);
    const m = /^(?:([a-z0-9]{1,10}):)?([a-z0-9]{1,20})$/i.exec(rest);
    if (!m) return null;
    const coin = /^k[A-Z0-9]{2,}$/.test(m[2]) ? m[2] : m[2].toUpperCase();
    return HL + (m[1] ? `${m[1].toLowerCase()}:${coin}` : coin);
  }
  const pair = s.toUpperCase();
  return /^[A-Z0-9]{2,20}$/.test(pair) ? pair : null;
}

export const isHyperliquid = (symbol: string) => symbol.startsWith(HL);

/** Hyperliquid serves no candles under one minute. */
export const minIntervalFor = (symbol: string) => (isHyperliquid(symbol) ? 60 : 1);

/**
 * The chart's ticker as Pine sees it. PineTS drops everything before a ":", so
 * venue separators use the provider's "__" (see provider.ts VENUE_SEP).
 */
export const pineTicker = (symbol: string) => (isHyperliquid(symbol) ? symbol.replaceAll(":", "__") : `BINANCE:${symbol}`);
