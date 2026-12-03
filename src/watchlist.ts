// The watchlist at the top of the side panel: your tickers with live price and
// 24-hour change. Clicking one loads it into the selected chart. Binance prices
// stream from Binance's public market-data websocket (each symbol's
// miniTicker, about once a second); Hyperliquid perps, crypto and HIP-3 stocks
// alike, are polled every few seconds. The full symbol list (Binance USDT pairs
// and live Hyperliquid perps) also feeds the symbol boxes' autocomplete.

import type { SymbolEntry } from "./symbolsearch";
import { isHyperliquid, normalizeSymbol } from "./symbols";

const BINANCE_REST = "https://data-api.binance.vision/api/v3";
const BINANCE_WS = "wss://data-stream.binance.vision/stream";
const HYPERLIQUID = "https://api.hyperliquid.xyz/info";
const HL_POLL_MS = 5000;
/** HIP-3 dexes with stock perps; the main dex has the crypto perps. */
const HL_DEXES = ["", "xyz"];

export const DEFAULT_WATCHLIST = [
  "BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT", "BNBUSDT",
  "HYPERLIQUID:BTC", "HYPERLIQUID:xyz:NVDA", "HYPERLIQUID:xyz:AAPL", "HYPERLIQUID:xyz:TSLA", "HYPERLIQUID:xyz:MSFT", "HYPERLIQUID:xyz:GOLD",
];

/** What the Daily column shows for a ticker. */
export interface ForecastCell {
  text: string;
  title: string;
  dir: "up" | "down" | "";
}

export interface Quote {
  last: number;
  /** Price 24 h ago (Binance's rolling open, Hyperliquid's prevDayPx). */
  prev: number;
}

export const changePct = (q: Quote) => (q.prev > 0 ? (q.last / q.prev - 1) * 100 : NaN);

/** Price with the digits the chart uses for that magnitude. */
export function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return "–";
  const digits = Math.min(8, Math.max(2, Math.ceil(-Math.log10(p || 1)) + 4));
  return p.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Display name and venue tag: BTCUSDT -> BTC / USDT, HYPERLIQUID:xyz:NVDA -> xyz:NVDA / HL. */
export function label(symbol: string): { name: string; tag: string } {
  if (isHyperliquid(symbol)) return { name: symbol.slice("HYPERLIQUID:".length), tag: "HL" };
  const m = /^(.+?)(USDT|USDC|FDUSD|BTC|ETH|BNB)$/.exec(symbol);
  return m ? { name: m[1], tag: m[2] } : { name: symbol, tag: "" };
}

interface HlMeta {
  dex: string;
  universe: { name: string; isDelisted?: boolean }[];
  ctxs: { dayNtlVlm?: string }[];
}

/**
 * Searchable symbols: Binance USDT pairs that traded in the last 24 hours
 * (the price list also keeps delisted pairs) and live Hyperliquid perps, each
 * with its 24-hour traded value for ranking.
 */
export function searchList(binance: { symbol: string; quoteVolume?: string; count?: number }[], hl: HlMeta[]): SymbolEntry[] {
  const spot = binance
    .filter((t) => t.symbol.endsWith("USDT") && Number(t.count ?? 1) > 0)
    .map((t) => ({ symbol: t.symbol, ...label(t.symbol), venue: "Binance spot", volumeUsd: Number(t.quoteVolume ?? 0) }));
  const perps = hl.flatMap((m) =>
    m.universe.flatMap((u, i) =>
      u.isDelisted
        ? []
        : [{ symbol: `HYPERLIQUID:${u.name}`, ...label(`HYPERLIQUID:${u.name}`), venue: m.dex ? "Hyperliquid stock perp" : "Hyperliquid perp", volumeUsd: Number(m.ctxs[i]?.dayNtlVlm ?? 0) }],
    ),
  );
  return [...spot, ...perps];
}

async function hlCtxs(dex: string): Promise<[{ universe: { name: string; isDelisted?: boolean }[] }, { markPx: string; midPx?: string | null; prevDayPx: string; dayNtlVlm?: string }[]]> {
  const res = await fetch(HYPERLIQUID, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs", ...(dex ? { dex } : {}) }) });
  if (!res.ok) throw new Error(`Hyperliquid ${res.status}`);
  return res.json();
}

export class Watchlist {
  private quotes = new Map<string, Quote>();
  private rows = new Map<string, { price: HTMLElement; change: HTMLElement; forecast: HTMLElement; row: HTMLElement }>();
  private active = "";
  private ws?: WebSocket;
  private wsKey = "";
  private retry?: ReturnType<typeof setTimeout>;
  private listEl: HTMLUListElement;
  readonly input: HTMLInputElement;

  constructor(
    root: HTMLElement,
    private symbols: string[],
    private onPick: (symbol: string) => void,
    private onChange: (symbols: string[]) => void,
    private onSearchList: (all: SymbolEntry[]) => void,
    private onCount: (n: number) => void,
    private forecastOf: (symbol: string) => ForecastCell,
  ) {
    this.listEl = document.createElement("ul");
    this.listEl.className = "wl-list";
    const form = document.createElement("form");
    form.className = "wl-add";
    this.input = document.createElement("input");
    this.input.placeholder = "Add ticker: SUIUSDT, xyz:AMD, HYPERLIQUID:ETH";
    this.input.spellcheck = false;
    this.input.autocomplete = "off";
    this.input.setAttribute("aria-label", "Add a ticker to the watchlist");
    form.append(this.input);
    form.onsubmit = (e) => {
      e.preventDefault();
      const s = normalizeSymbol(this.input.value);
      if (!s) return void this.input.setCustomValidity("Use a Binance pair (SUIUSDT) or a Hyperliquid perp (HYPERLIQUID:ETH, xyz:AMD)");
      this.input.setCustomValidity("");
      this.input.value = "";
      if (!this.symbols.includes(s)) {
        this.symbols = [...this.symbols, s];
        this.onChange(this.symbols);
        this.render();
        this.connect();
      }
    };
    this.input.oninput = () => this.input.setCustomValidity("");
    const head = document.createElement("div");
    head.className = "wl-cols";
    head.innerHTML = `<span>Ticker</span><span>Price</span><span>24h</span><span title="Combined Forecast on daily bars at the last daily close (-20 to +20), and the long-only, volatility-sized position it implies">CF</span>`;
    root.replaceChildren(head, this.listEl, form);
    this.render();
    this.connect();
    void this.pollHyperliquid();
    setInterval(() => void this.pollHyperliquid(), HL_POLL_MS);
    void this.loadSearchList();
  }

  /** Highlight the selected chart's ticker. */
  setActive(symbol: string) {
    this.active = symbol;
    for (const [s, r] of this.rows) r.row.classList.toggle("active", s === symbol);
  }

  private render() {
    this.rows.clear();
    this.onCount(this.symbols.length);
    this.listEl.replaceChildren(
      ...this.symbols.map((symbol) => {
        const li = document.createElement("li");
        li.className = "wl-row" + (symbol === this.active ? " active" : "");
        const pick = document.createElement("button");
        pick.type = "button";
        pick.className = "wl-pick";
        pick.title = `Load ${symbol} into the selected chart`;
        const { name, tag } = label(symbol);
        const nameEl = document.createElement("span");
        nameEl.className = "wl-name";
        nameEl.textContent = name;
        const tagEl = document.createElement("small");
        tagEl.textContent = tag;
        nameEl.append(tagEl);
        const price = document.createElement("span");
        price.className = "wl-price";
        const change = document.createElement("span");
        change.className = "wl-change";
        const forecast = document.createElement("span");
        forecast.className = "wl-fcst";
        pick.append(nameEl, price, change, forecast);
        pick.onclick = () => this.onPick(symbol);
        const del = document.createElement("button");
        del.type = "button";
        del.className = "icon wl-del";
        del.textContent = "✕";
        del.title = `Remove ${symbol}`;
        del.setAttribute("aria-label", `Remove ${symbol} from the watchlist`);
        del.onclick = () => {
          this.symbols = this.symbols.filter((s) => s !== symbol);
          this.onChange(this.symbols);
          this.render();
          this.connect();
        };
        li.append(pick, del);
        this.rows.set(symbol, { price, change, forecast, row: li });
        this.paint(symbol);
        this.paintForecast(symbol);
        return li;
      }),
    );
  }

  /** Redraw a ticker's Daily cell (its forecast arrived or changed). */
  paintForecast(symbol: string) {
    const r = this.rows.get(symbol);
    if (!r) return;
    const c = this.forecastOf(symbol);
    r.forecast.textContent = c.text;
    r.forecast.title = c.title;
    r.forecast.dataset.dir = c.dir;
  }

  get list(): string[] {
    return this.symbols;
  }

  private paint(symbol: string) {
    const r = this.rows.get(symbol);
    const q = this.quotes.get(symbol);
    if (!r) return;
    r.price.textContent = q ? fmtPrice(q.last) : "…";
    const pct = q ? changePct(q) : NaN;
    r.change.textContent = Number.isFinite(pct) ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "";
    r.change.dataset.dir = pct > 0 ? "up" : pct < 0 ? "down" : "";
  }

  /** One websocket for every Binance symbol in the list; reopened when the list changes. */
  private connect() {
    const spot = this.symbols.filter((s) => !isHyperliquid(s));
    const key = spot.join(",");
    if (key === this.wsKey && this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.wsKey = key;
    clearTimeout(this.retry);
    this.ws?.close();
    this.ws = undefined;
    if (!spot.length) return;
    const ws = new WebSocket(`${BINANCE_WS}?streams=${spot.map((s) => `${s.toLowerCase()}@miniTicker`).join("/")}`);
    this.ws = ws;
    ws.onmessage = (ev) => {
      const d = (JSON.parse(ev.data as string) as { data?: { s: string; c: string; o: string } }).data;
      if (!d) return;
      this.quotes.set(d.s, { last: +d.c, prev: +d.o });
      this.paint(d.s);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.retry = setTimeout(() => this.connect(), 3000);
    };
  }

  private async pollHyperliquid() {
    const wanted = this.symbols.filter(isHyperliquid);
    if (!wanted.length || document.hidden) return;
    const dexes = HL_DEXES.filter((dex) => wanted.some((s) => (dex ? s.startsWith(`HYPERLIQUID:${dex}:`) : !s.slice(12).includes(":"))));
    for (const dex of dexes) {
      try {
        const [meta, ctxs] = await hlCtxs(dex);
        meta.universe.forEach((u, i) => {
          const symbol = `HYPERLIQUID:${u.name}`;
          if (!this.rows.has(symbol)) return;
          const c = ctxs[i];
          this.quotes.set(symbol, { last: +(c.midPx ?? c.markPx), prev: +c.prevDayPx });
          this.paint(symbol);
        });
      } catch {
        /* keep the last prices; the next poll retries */
      }
    }
  }

  private async loadSearchList() {
    try {
      const [binance, ...hl] = await Promise.all([
        fetch(`${BINANCE_REST}/ticker/24hr?type=MINI`).then((r) => r.json() as Promise<{ symbol: string; quoteVolume: string; count: number }[]>),
        ...HL_DEXES.map(async (dex) => {
          const [meta, ctxs] = await hlCtxs(dex);
          return { dex, universe: meta.universe, ctxs };
        }),
      ]);
      this.onSearchList(searchList(binance, hl));
    } catch {
      /* the symbol boxes keep their short built-in list */
    }
  }
}
