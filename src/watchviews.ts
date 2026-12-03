// Tabs above the watchlist: your list, Market Desk's "Where to look now" (coins
// ranked by fill size in Hyperliquidated's retained tape) and its daily
// forecast watch (Real Trading Research's bullish and bearish pairs), and the
// price vs forecast divergences among your own tickers. A view polls only
// while it is showing; clicking a coin loads it into the selected chart.
// The two Market Desk views need it running (see the Trenches menu).

import { byUpper, chartSymbolFor, fetchForecast, fetchTape, fmtUsd, rankFills, type ForecastPair, type ForecastWatch, type Tape } from "./marketdesk";
import { START_COMMAND } from "./trenches";

export type WatchView = "list" | "radar" | "forecast" | "divergence";

const TABS: { id: WatchView; label: string; title: string }[] = [
  { id: "list", label: "My list", title: "Your tickers" },
  { id: "radar", label: "Where to look", title: "Market Desk: coins ranked by fill size in the Hyperliquid tape it keeps" },
  { id: "forecast", label: "Forecast watch", title: "Market Desk: today's bullish and bearish pairs from Real Trading Research" },
  { id: "divergence", label: "Divergence", title: "Your tickers where price and the Combined Forecast disagreed at their latest turning points" },
];
const RADAR_MS = 5_000;
const FORECAST_MS = 10 * 60_000;
/** The divergence scan only recomputes once a bar closes; checking each minute catches the close. */
const DIVERGENCE_MS = 60_000;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

function downNote(err: unknown): HTMLElement {
  const box = el("div", "wv-down");
  box.append(el("p", undefined, `Market Desk isn't answering (${err instanceof Error ? err.message : String(err)}). Start it in a terminal:`), el("code", undefined, START_COMMAND));
  return box;
}

export class WatchViews {
  private view: WatchView;
  private timer?: ReturnType<typeof setInterval>;
  private buttons = new Map<WatchView, HTMLButtonElement>();

  constructor(
    tabs: HTMLElement,
    private panels: Record<WatchView, HTMLElement>,
    initial: WatchView,
    private onView: (v: WatchView) => void,
    private onPick: (symbol: string) => void,
    /** Symbols pinechart can chart, for linking forecast pairs. */
    private known: () => Set<string>,
    /** Views that load and render themselves: called when shown and on each poll. */
    private own: Partial<Record<WatchView, () => void>> = {},
  ) {
    this.view = initial;
    for (const t of TABS) {
      const b = el("button", "wv-tab", t.label);
      b.type = "button";
      b.title = t.title;
      b.setAttribute("role", "tab");
      b.onclick = () => this.show(t.id);
      this.buttons.set(t.id, b);
      tabs.append(b);
    }
    this.show(initial);
    document.addEventListener("visibilitychange", () => !document.hidden && this.load());
  }

  show(v: WatchView) {
    this.view = v;
    for (const [id, b] of this.buttons) {
      b.setAttribute("aria-selected", String(id === v));
      this.panels[id].hidden = id !== v;
    }
    clearInterval(this.timer);
    if (v !== "list") {
      this.timer = setInterval(() => !document.hidden && this.load(), v === "radar" ? RADAR_MS : v === "divergence" ? DIVERGENCE_MS : FORECAST_MS);
      void this.load();
    }
    this.onView(v);
  }

  private async load() {
    const v = this.view;
    const own = this.own[v];
    if (own) return own();
    if (v === "radar") {
      try {
        this.renderRadar(await fetchTape());
      } catch (e) {
        this.panels.radar.replaceChildren(downNote(e));
      }
    } else if (v === "forecast") {
      try {
        this.renderForecast(await fetchForecast());
      } catch (e) {
        this.panels.forecast.replaceChildren(downNote(e));
      }
    }
  }

  private renderRadar(tape: Tape) {
    const rows = tape.rows ?? [];
    const leaders = rankFills(rows);
    const nonBot = rows.filter((r) => !r.bot).length;
    const state = tape.state === "current" ? "live source" : tape.state === "quiet" ? "source OK, no new fills" : `source ${tape.state || "unavailable"}`;
    const head = el("p", "wv-status", `${nonBot} non-bot fills of ${fmtUsd(tape.min_usd ?? 10_000)}+ · ${state}`);
    head.title = "Fills reported by Hyperliquidated and kept by Market Desk: a retained selection, not the whole market. Ranked by total buy + sell dollars; bots (by the source's flag) left out.";
    const max = leaders[0] ? leaders[0].buy + leaders[0].sell : 1;
    const list = el("ol", "wv-list");
    leaders.forEach((r, i) => {
      const total = r.buy + r.sell;
      const b = el("button", "wv-row");
      b.type = "button";
      b.title = `Load HYPERLIQUID:${r.coin} into the selected chart. Buys ${fmtUsd(r.buy)}, sells ${fmtUsd(r.sell)}.`;
      const bar = el("span", "wv-bar");
      bar.style.setProperty("--w", String(total / max));
      bar.style.setProperty("--buy", `${total ? (r.buy / total) * 100 : 50}%`);
      b.append(el("span", "wv-rank", String(i + 1).padStart(2, "0")), el("strong", undefined, r.coin), el("span", "wv-usd", fmtUsd(total)), el("span", "wv-meta", `${r.count} fills · ${r.wallets} wallets`), bar);
      b.onclick = () => this.onPick(`HYPERLIQUID:${r.coin}`);
      const li = el("li");
      li.append(b);
      list.append(li);
    });
    if (!leaders.length) list.append(el("li", "wv-empty", "No retained fills to rank yet; the source may be delayed."));
    this.panels.radar.replaceChildren(head, list);
  }

  private renderForecast(f: ForecastWatch) {
    const known = byUpper(this.known());
    const retrieved = new Date(f.retrieved_at_ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    const head = el("p", "wv-status");
    head.append(`List for ${f.list_day_utc} (UTC) · retrieved ${retrieved}${f.state === "current" ? "" : ` · ${f.state}`} · `);
    const src = el("a", undefined, "Real Trading Research ↗");
    src.href = f.source;
    src.target = "_blank";
    src.rel = "noopener noreferrer";
    head.append(src);
    const column = (title: string, cls: string, pairs: ForecastPair[]) => {
      const sec = el("section", `wv-fcol ${cls}`);
      sec.append(el("h3", undefined, `${title} · ${pairs.length}`));
      const ul = el("ul", "wv-flist");
      for (const p of pairs) {
        const symbol = chartSymbolFor(p, known);
        const b = el("button", "wv-frow");
        b.type = "button";
        b.append(el("span", undefined, p.pair), el("span", "wv-score", `${p.score > 0 ? "+" : ""}${p.score}`));
        if (symbol) {
          b.title = `Load ${symbol} into the selected chart`;
          b.onclick = () => this.onPick(symbol);
        } else {
          b.disabled = true;
          b.title = "Not a Binance USDT pair or Hyperliquid perp pinechart can chart";
        }
        const li = el("li");
        li.append(b);
        ul.append(li);
      }
      sec.append(ul);
      return sec;
    };
    const cols = el("div", "wv-fcols");
    cols.append(column("Bullish", "is-bull", f.bullish ?? []), column("Bearish", "is-bear", f.bearish ?? []));
    const note = el("p", "wv-note", "The source calls these bullish and bearish; it doesn't define the score as a return, probability or trading instruction. Its daily rollover starts at 00:00 UTC.");
    this.panels.forecast.replaceChildren(head, cols, note);
  }
}
