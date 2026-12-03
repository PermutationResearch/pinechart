// The watchlist's Divergence tab: your tickers whose price and Combined
// Forecast disagreed at their latest turning points, on the timeframe picked
// above the list, newest first. Clicking one loads it into the selected chart
// on that timeframe.

import type { Divergence } from "./divergence";
import { PIVOT } from "./divergence";
import { SCAN_INTERVALS, type DivergenceScan } from "./divergencescan";
import { fmtPrice, label } from "./watchlist";

/** Divergences whose later turning point is at most this many closed bars old are listed. */
export const RECENT = 20;

export interface DivergenceViewOpts {
  scan: DivergenceScan;
  symbols: string[];
  interval: number;
  onInterval: (interval: number) => void;
  onPick: (symbol: string, interval: number) => void;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const KIND: Record<Divergence["kind"], string> = { bearish: "▼ Bearish div", bullish: "▲ Bullish div" };

const signed = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}`;
const when = (t: number) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** One line on what the two turning points show. */
export function describe(d: Divergence): string {
  const move = (d.to.price / d.from.price - 1) * 100;
  return `price ${move >= 0 ? "+" : ""}${move.toFixed(1)}% · forecast ${signed(d.from.forecast)} → ${signed(d.to.forecast)}`;
}

export function renderDivergence(panel: HTMLElement, o: DivergenceViewOpts) {
  const tfName = SCAN_INTERVALS.find(([, s]) => s === o.interval)?.[0] ?? `${o.interval}s`;
  const tfs = el("div", "dv-tfs");
  tfs.setAttribute("role", "group");
  tfs.setAttribute("aria-label", "Timeframe to scan");
  for (const [name, secs] of SCAN_INTERVALS) {
    const b = el("button", "dv-tf", name);
    b.type = "button";
    b.setAttribute("aria-pressed", String(secs === o.interval));
    b.onclick = () => o.onInterval(secs);
    tfs.append(b);
  }

  const found: { symbol: string; d: Divergence }[] = [];
  const quiet: string[] = [];
  const failed: string[] = [];
  let pending = 0;
  let done = 0;
  let asOf = 0;
  for (const symbol of o.symbols) {
    const r = o.scan.get(symbol, o.interval);
    const err = o.scan.error(symbol, o.interval);
    // A stale result stays listed while its ticker recomputes.
    if (o.scan.pending(symbol, o.interval) || (!r && !err)) pending++;
    else done++;
    if (r) {
      asOf = Math.max(asOf, r.asOf);
      const recent = r.divergences.filter((d) => d.barsAgo <= RECENT);
      if (recent.length) for (const d of recent) found.push({ symbol, d });
      else quiet.push(label(symbol).name);
    } else if (err) failed.push(`${label(symbol).name} (${err})`);
  }
  found.sort((a, b) => a.d.barsAgo - b.d.barsAgo);

  const scanned = pending ? `scanning, ${done} of ${o.symbols.length} done` : asOf ? `as of the ${when(asOf)} bar` : "";
  const head = el("p", "wv-status", `Your ${o.symbols.length} tickers on ${tfName} closes${scanned ? ` · ${scanned}` : ""}`);

  const list = el("ol", "wv-list");
  for (const { symbol, d } of found) {
    const b = el("button", "wv-row dv-row");
    b.type = "button";
    b.dataset.kind = d.kind;
    const { name, tag } = label(symbol);
    const coin = el("strong", undefined, name);
    coin.append(el("small", undefined, ` ${tag}`));
    b.append(
      el("span", "dv-kind", KIND[d.kind]),
      coin,
      el("span", "wv-usd", `${d.barsAgo} bars ago`),
      el("span", "wv-meta", describe(d)),
    );
    b.title =
      `${KIND[d.kind]} on ${tfName}: price ${fmtPrice(d.from.price)} (${when(d.from.time)}) → ${fmtPrice(d.to.price)} (${when(d.to.time)}), ` +
      `Combined Forecast ${signed(d.from.forecast)} → ${signed(d.to.forecast)}. Click to load ${symbol} on ${tfName}.`;
    b.onclick = () => o.onPick(symbol, o.interval);
    const li = el("li");
    li.append(b);
    list.append(li);
  }
  if (!found.length) list.append(el("li", "wv-empty", pending ? "Scanning…" : `No divergence in the last ${RECENT} ${tfName} bars.`));

  const extra: HTMLElement[] = [];
  if (quiet.length && found.length) extra.push(el("p", "wv-note", `No recent divergence: ${quiet.join(", ")}`));
  if (failed.length) extra.push(el("p", "wv-note", `Not scanned: ${failed.join(", ")}`));
  extra.push(
    el(
      "p",
      "wv-note",
      `Bearish div: price higher high, forecast lower high. Bullish div: price lower low, forecast higher low. Shows up ${PIVOT} bars after the turn.`,
    ),
  );
  panel.replaceChildren(tfs, head, list, ...extra);
}
