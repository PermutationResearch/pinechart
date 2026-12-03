import "./style.css";
import type { IPineInput } from "pinets";
import { PriceChart } from "./chart";
import { INTERVALS } from "./core";
import { EXAMPLES } from "./pine/examples";
import type { IndicatorResult } from "./indicator";
import { OrderFlowPanel } from "./orderflow/panel";
import { migrateOrderFlow, type OrderFlowSettings } from "./orderflow/settings";
import { ChartView, type PanelMarket, type ViewEvents } from "./panels";

import { fingerprint, syncWithLibrary, takeLibraryVersion, titleOf, type LibraryScript, type SyncState } from "./library";

/** Bundled scripts in src/pine/library/*.pine. */
const LIBRARY: LibraryScript[] = Object.entries(
  import.meta.glob<string>("./pine/library/*.pine", { query: "?raw", import: "default", eager: true }),
).map(([path, code]) => ({ id: path, name: titleOf(code) ?? path, code }));
import { PineEngine } from "./pine/engine";
import { normalizeSymbol } from "./symbols";
import { splitIndicators } from "./chartlists";
import { SplitHandles, clampShare, type Split } from "./splits";
import { setupTrenches } from "./trenches";
import { DEFAULT_WATCHLIST, Watchlist } from "./watchlist";
import { attachSymbolSearch, knownSymbols, setFavourites, setSymbolEntries } from "./symbolsearch";
import { WatchViews, type WatchView } from "./watchviews";
import { DailyWatch, WATCH_PREFIX, type DailyForecast } from "./dailywatch";
import { DEFAULT_INTERVAL, DivergenceScan, SCAN_INTERVALS, SCAN_PREFIX } from "./divergencescan";
import { renderDivergence } from "./divergenceview";
import type { WorkerOut } from "./pine/protocol";

// ---------- persisted state ----------

type PaneMode = "auto" | "own" | "price";

interface SavedIndicator {
  key: string;
  code: string;
  inputs: Record<string, unknown>;
  visible: boolean;
  /** Where to draw: as the script declares (overlay=), its own pane, or on price. */
  pane?: PaneMode;
  /** Hide the script's table.new() dashboards. */
  hideTables?: boolean;
  /** Leave plot names off the price-scale tags (values stay). */
  hideNames?: boolean;
  /** Library file it came from, and the fingerprint of the code it was given (see library.ts). */
  library?: string;
  libraryHash?: string;
}

const PANE_NEXT: Record<PaneMode, PaneMode> = { auto: "own", own: "price", price: "auto" };
const PANE_LABEL: Record<PaneMode, string> = { auto: "auto", own: "pane", price: "price" };

function placed(ind: SavedIndicator, r: IndicatorResult): IndicatorResult {
  const pane = ind.pane ?? "auto";
  const shown = { ...r, tables: ind.hideTables ? [] : r.tables, hideNames: ind.hideNames };
  return pane === "auto" ? shown : { ...shown, overlay: pane === "price" };
}
interface Saved {
  symbol: string;
  interval: number;
  indicators: SavedIndicator[];
  /** The indicator panel is hidden. */
  sideCollapsed?: boolean;
  /** Any saved version; read through migrateOrderFlow. The active chart's settings. */
  orderflow?: unknown;
  /** Each chart's own order-flow settings, by slot. */
  chartOrderflow?: unknown[];
  /** Order-flow cards left open in the panel. */
  orderflowOpen?: ("footprint" | "profile" | "vwap" | "flow")[];
  /** Side panel sections folded to their header. */
  collapsedSections?: ("orderflow" | "indicators")[];
  /** Charts on screen (1-4), each slot's market (kept beyond the layout so growing it
   * brings them back), and the slot the toolbar and indicators work on. symbol and
   * interval mirror the active chart. Older saves kept the extra charts in panels. */
  charts?: PanelMarket[];
  active?: number;
  /** Tickers in the side panel's watchlist. */
  watchlist?: string[];
  /** Which watchlist view is open: your list, Market Desk's ranking or forecast watch, or Divergence. */
  watchView?: WatchView;
  /** Timeframe (s) the Divergence tab scans. */
  divInterval?: number;
  /** Divider positions per layout (1-4), as shares of the charts area. */
  splits?: Record<number, Split>;
  /** Each chart's own indicators, by slot. `indicators` is the active chart's list. */
  chartIndicators?: SavedIndicator[][];
  layout?: number;
  panels?: PanelMarket[];
}

const STORE = "pinechart.v1";
const newKey = () => Math.random().toString(36).slice(2, 10);

function load(): Saved {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw) return JSON.parse(raw) as Saved;
  } catch {
    /* private mode or corrupt entry: fall through to defaults */
  }
  return {
    symbol: "BTCUSDT",
    interval: 60,
    indicators: [EXAMPLES[0], EXAMPLES[1]].map((e) => ({ key: newKey(), code: e.code, inputs: {}, visible: true })),
  };
}

const state = load();

/**
 * Each chart's own indicator list, by slot; adding, editing or removing one
 * touches only the chart it's on. state.indicators is always the selected
 * chart's array (the same object), so the list and editor work on it. Saves
 * from before per-chart lists had one list shown on every chart: each chart
 * keeps a copy, with its own keys, so nothing disappears.
 */
const lists: SavedIndicator[][] =
  state.chartIndicators ?? splitIndicators(state.indicators, state.charts?.length ?? 1 + (state.panels?.length ?? 0), state.active ?? 0, newKey);
state.chartIndicators = lists;
state.indicators = lists[Math.max(0, Math.min(lists.length - 1, Math.round(state.active ?? 0)))] ?? (lists[0] = []);

/** Library sync result per indicator: unedited ones take library updates on load. */
const librarySync = new Map<string, SyncState>(lists.flat().map((ind) => [ind.key, syncWithLibrary(ind, LIBRARY)]));
const save = () => {
  try {
    localStorage.setItem(STORE, JSON.stringify(state));
  } catch {
    /* storage unavailable; the session still works */
  }
};
if ([...librarySync.values()].includes("updated")) save();

// Per-indicator runtime info, not persisted.
interface Runtime {
  title?: string;
  error?: string;
  warnings: string[];
  notes: string[];
  ms?: number;
  inputs: IPineInput[];
  /** Last result, so view toggles redraw without a rerun. */
  last?: IndicatorResult;
  /** A run for the current series hasn't finished yet. */
  pending?: boolean;
}

/** Last result per indicator, series and script version: switching back to a
 * timeframe shows it at once while a fresh run catches up with the live bars. */
const lastResults = new Map<string, IndicatorResult>();
const LAST_RESULTS_KEPT = 64;
const resultKey = (ind: SavedIndicator, m: PanelMarket) => `${ind.key}|${m.symbol}|${m.interval}|${fingerprint(ind.code + JSON.stringify(ind.inputs))}`;
const runtime = new Map<string, Runtime>();

/** Per chart and indicator: what is drawn there, how long it took, whether a run is pending. */
interface ChartRun {
  last?: IndicatorResult;
  ms?: number;
  pending?: boolean;
  error?: string;
  lastRun?: number;
}
const chartRuns = new Map<string, ChartRun>();
const cr = (view: ChartView, key: string) => {
  const id = `${view.id}|${key}`;
  let r = chartRuns.get(id);
  if (!r) chartRuns.set(id, (r = {}));
  return r;
};
const rt = (key: string) => {
  let r = runtime.get(key);
  if (!r) runtime.set(key, (r = { warnings: [], notes: [], inputs: [] }));
  return r;
};

// ---------- DOM ----------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const symbolInput = $<HTMLInputElement>("symbol");
const intervalBar = $("intervals");
const statusDot = $("status");
const list = $("ind-list");
const editor = $("editor");
const codeArea = $<HTMLTextAreaElement>("code");
const inputsBox = $("inputs");
const edStatus = $("ed-status");
const examples = $<HTMLSelectElement>("examples");
const upload = $<HTMLInputElement>("upload");
const layout = document.querySelector<HTMLElement>(".layout")!;
const side = $("side");
const sideToggle = $<HTMLButtonElement>("side-toggle");

/** The active chart: the one the toolbar works on (every chart has the indicators). */
let chart!: PriceChart;
let editing: string | null = null;

// ---------- Pine ----------

const engine = new PineEngine(onPine);
const LIVE_RECALC_MS = 1000;

/**
 * Run the indicators on one chart. Bar closes recalc everything. Open-bar
 * updates recalc only on the chart you work on, each indicator at most every
 * max(1 s, 4 x its last run time), so heavy scripts stay live without
 * hogging the workers; the other charts recalc on each bar close.
 */
function runOn(view: ChartView, barClosed = true) {
  const now = performance.now();
  for (const ind of listOf(view)) {
    if (!ind.visible) continue;
    const r = cr(view, ind.key);
    if (!barClosed) {
      if (view !== views[active]) continue;
      const gap = Math.max(LIVE_RECALC_MS, 4 * (r.ms ?? 0));
      if (engine.busy(view.id, ind.key) || now - (r.lastRun ?? 0) < gap) continue;
    }
    r.lastRun = now;
    engine.run(view.id, ind.key, ind.code, ind.inputs);
  }
}

/** A chart's own indicators. */
function listOf(view: ChartView): SavedIndicator[] {
  const slot = views.indexOf(view);
  return slot < 0 ? [] : (lists[slot] ??= []);
}

/** Run one of the selected chart's indicators (added, edited, shown again). */
function runInd(ind: SavedIndicator) {
  const v = views[active];
  engine.run(v.id, ind.key, ind.code, ind.inputs);
}

function removeInd(key: string) {
  views[active].chart.remove(key);
}

function drawOn(view: ChartView, ind: SavedIndicator, result: IndicatorResult) {
  const r = cr(view, ind.key);
  try {
    view.chart.draw(ind.key, placed(ind, result));
  } catch (e) {
    r.error = `chart: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** Redraw one of the selected chart's indicators from its last result (a view toggle, no rerun). */
function redraw(ind: SavedIndicator) {
  const v = views[active];
  const last = cr(v, ind.key).last;
  if (ind.visible && last) drawOn(v, ind, last);
}

/** The indicator list shows the active chart's run times and errors. */
function syncRuntime() {
  const view = views[active];
  if (!view) return;
  for (const ind of state.indicators) {
    const r = rt(ind.key);
    const c = cr(view, ind.key);
    r.ms = c.ms;
    r.pending = c.pending;
    r.error = c.error;
    if (c.last) r.last = c.last;
  }
}

function onPine(m: WorkerOut) {
  // The watchlist's daily forecasts and divergence scans run as series of their own.
  if (m.series.startsWith(WATCH_PREFIX)) return dailyWatch?.onResult(m.series, m.type === "result" ? m.result : undefined, m.type === "error" ? m.error : undefined);
  if (m.series.startsWith(SCAN_PREFIX)) return divergenceScan?.onResult(m.series, m.type === "result" ? m.result : undefined, m.type === "error" ? m.error : undefined);
  const view = views.find((v) => v.id === m.series);
  const ind = view && listOf(view).find((i) => i.key === m.key);
  if (!ind || !view) return;
  const r = rt(m.key);
  const c = cr(view, m.key);
  if (m.type === "error") {
    c.error = m.error;
  } else {
    c.error = undefined;
    c.last = m.result;
    c.ms = m.ms;
    c.pending = false;
    r.title = m.result.title;
    r.warnings = m.result.warnings;
    r.notes = m.result.notes;
    const k = resultKey(ind, view.market);
    lastResults.delete(k);
    lastResults.set(k, m.result);
    if (lastResults.size > LAST_RESULTS_KEPT) lastResults.delete(lastResults.keys().next().value!);
    performance.mark(`pine:${m.result.title ?? m.key}`, { detail: { chart: view.id, ms: Math.round(m.ms), dataMs: Math.round(m.dataMs) } });
    const inputsChanged = JSON.stringify(r.inputs) !== JSON.stringify(m.inputs);
    r.inputs = m.inputs;
    if (ind.visible) drawOn(view, ind, m.result);
    if (inputsChanged && editing === m.key) renderInputs();
  }
  syncRuntime();
  renderList();
  if (editing === m.key) renderEditorStatus();
}

// ---------- indicators on the active chart ----------

/** After a symbol or timeframe change: draw each indicator's last result for
 * this series if there is one, else blank its plots (panes stay put) until
 * its run finishes, instead of leaving the old series' lines on new bars. */
function showKnownResults(view: ChartView) {
  for (const ind of listOf(view)) {
    if (!ind.visible) continue;
    const c = cr(view, ind.key);
    const known = lastResults.get(resultKey(ind, view.market));
    c.pending = !known;
    if (known) {
      c.last = known;
      drawOn(view, ind, known);
    } else view.chart.blank(ind.key);
  }
  syncRuntime();
  renderList();
}

// The order-flow panel shows where footprint data starts; refresh it as data arrives.
setInterval(() => renderOrderFlowStatus(), 1000);

// ---------- toolbar ----------

symbolInput.value = state.symbol;
$("sym-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const s = normalizeSymbol(symbolInput.value);
  if (!s) return toast("Use a Binance spot pair (BTCUSDT) or a Hyperliquid perp (HYPERLIQUID:BTC, xyz:NVDA)");
  setActiveMarket({ ...views[active].market, symbol: s });
  symbolInput.blur();
});

for (const [label, secs] of INTERVALS) {
  const b = document.createElement("button");
  b.textContent = label;
  b.dataset.secs = String(secs);
  b.onclick = () => setActiveMarket({ ...views[active].market, interval: secs });
  intervalBar.append(b);
}
function renderIntervals() {
  for (const b of intervalBar.querySelectorAll("button")) b.setAttribute("aria-pressed", String(Number(b.dataset.secs) === state.interval));
}

// ---------- order flow ----------

/** Each chart's own order-flow settings, by slot; the panel edits the selected chart's.
 * Saves from before kept one set for all charts: each chart starts with a copy. */
const ofs: OrderFlowSettings[] = (state.chartOrderflow ?? lists.map(() => state.orderflow)).map(migrateOrderFlow);
const ofOf = (slot: number) => (ofs[slot] ??= migrateOrderFlow(undefined));

const ofPanel = new OrderFlowPanel(
  $("of"),
  ofOf(Math.max(0, Math.round(state.active ?? 0))),
  new Set(state.orderflowOpen ?? ["footprint"]),
  (next) => {
    ofs[active] = structuredClone(next);
    state.chartOrderflow = ofs;
    state.orderflow = structuredClone(next);
    save();
    views[active].setOrderFlow(structuredClone(next));
  },
  (open) => {
    state.orderflowOpen = open;
    save();
  },
  state.collapsedSections?.includes("orderflow") ?? false,
  (collapsed) => setCollapsed("orderflow", collapsed),
);

function setCollapsed(section: "orderflow" | "indicators", collapsed: boolean) {
  const rest = (state.collapsedSections ?? []).filter((s) => s !== section);
  state.collapsedSections = collapsed ? [...rest, section] : rest;
  save();
}

function renderOrderFlowStatus() {
  const label = INTERVALS.find(([, s]) => s === state.interval)?.[0] ?? `${state.interval}s`;
  ofPanel.setContext({
    target: views.length > 1 ? `${state.symbol} ${label}` : "",
    interval: state.interval,
    coverageFrom: chart.orderflow.store.firstTime(),
    hyperliquid: state.symbol.startsWith("HYPERLIQUID:"),
  });
}

// ---------- charts: layout and the active chart ----------

const chartsEl = $("charts");
const layoutBar = $("layouts");
const sideTarget = $("side-target");
const views: ChartView[] = [];
let active = 0;
let watchlist: Watchlist | undefined;
let dailyWatch: DailyWatch | undefined;
let divergenceScan: DivergenceScan | undefined;
const splits = new SplitHandles(chartsEl, (layout, split) => {
  state.splits = { ...state.splits, [layout]: split };
  save();
});
const CHART_DEFAULTS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "BNBUSDT"];
const markets: PanelMarket[] = state.charts ?? [{ symbol: state.symbol, interval: state.interval }, ...(state.panels ?? [])];
active = Math.max(0, Math.round(state.active ?? 0));

function defaultMarket(i: number): PanelMarket {
  if (markets[i]) return markets[i];
  const used = new Set(views.map((v) => v.market.symbol));
  return { symbol: CHART_DEFAULTS.find((s) => !used.has(s)) ?? "BTCUSDT", interval: views[0]?.market.interval ?? 60 };
}

function saveCharts() {
  views.forEach((v, i) => (markets[i] = v.market));
  state.charts = markets.slice(0, 4);
  state.active = active;
  state.chartOrderflow = ofs;
  state.orderflow = structuredClone(ofOf(active));
  state.symbol = views[active].market.symbol;
  state.interval = views[active].market.interval;
  delete state.panels;
  save();
}

/** The toolbar, the title and the indicator panel follow the active chart. */
function showActiveMarket() {
  const m = views[active].market;
  state.symbol = m.symbol;
  state.interval = m.interval;
  symbolInput.value = m.symbol;
  renderIntervals();
  document.title = `${m.symbol} · pinechart`;
  const label = INTERVALS.find(([, s]) => s === m.interval)?.[0] ?? `${m.interval}s`;
  sideTarget.textContent = views.length > 1 ? `on ${m.symbol} ${label}` : "";
  watchlist?.setActive(m.symbol);
  renderOrderFlowStatus();
}

function renderStatus() {
  const v = views[active];
  statusDot.dataset.state = v.status;
  statusDot.title = v.statusDetail ?? v.status;
  // Stays up while the selected chart's feed is down (core unreachable, or its history fetch failed):
  // without the core nothing loads, timeframe switches included.
  const banner = $("core-down");
  banner.hidden = v.status !== "down";
  if (v.status === "down") banner.textContent = v.statusDetail ?? "core unreachable";
}

/** Change the active chart's market from the toolbar. */
function setActiveMarket(m: PanelMarket) {
  const v = views[active];
  v.setMarket(m);
  if (v.market.interval !== m.interval) toast("Hyperliquid has no candles under 1 minute; switched to 1m");
  performance.clearMarks();
  performance.mark("tf:request");
  showActiveMarket();
  saveCharts();
}

/** Make slot i the chart the toolbar works on. Every chart keeps its indicators. */
function activate(i: number, force = false) {
  if (!force && i === active && chart === views[i].chart) return;
  views[active]?.setActive(false);
  active = i;
  const v = views[i];
  v.setActive(true);
  chart = v.chart;
  state.indicators = listOf(v);
  ofPanel.setSettings(ofOf(i));
  // The editor belonged to the previous chart's indicator.
  if (editing && !state.indicators.some((ind) => ind.key === editing)) closeEditor();
  showActiveMarket();
  renderStatus();
  saveCharts();
  syncRuntime();
  renderList();
}

const viewEvents: ViewEvents = {
  onSnapshot(view, bars, fresh) {
    if (view === views[active]) performance.mark("tf:snapshot");
    // A reconnect keeps what's drawn; a new symbol or timeframe shows known results or blanks.
    if (fresh) showKnownResults(view);
    engine.reset(view.id, bars, view.market.symbol, view.market.interval);
    runOn(view);
    if (view === views[active]) requestAnimationFrame(() => performance.mark("tf:painted"));
  },
  onBar(view, { bar, closed }) {
    engine.bar(view.id, bar);
    runOn(view, closed);
  },
  onStatus(view) {
    if (view !== views[active]) return;
    renderStatus();
  },
  onActivate(view) {
    const i = views.indexOf(view);
    if (i >= 0) activate(i);
  },
  onChange(view) {
    if (view === views[active]) showActiveMarket();
    saveCharts();
  },
  onSwap(view) {
    const i = views.indexOf(view);
    if (i <= 0) return;
    // Indicators go with their market: clear both charts, exchange lists and markets.
    for (const ind of lists[0] ?? []) views[0].chart.remove(ind.key);
    for (const ind of lists[i] ?? []) view.chart.remove(ind.key);
    [lists[0], lists[i]] = [lists[i] ?? [], lists[0] ?? []];
    [ofs[0], ofs[i]] = [ofOf(i), ofOf(0)];
    views[0].setOrderFlow(structuredClone(ofs[0]));
    view.setOrderFlow(structuredClone(ofs[i]));
    const first = views[0].market;
    views[0].setMarket(view.market);
    view.setMarket(first);
    activate(0, true);
  },
};

function applyLayout() {
  const n = Math.min(4, Math.max(1, state.layout ?? 1));
  let force = !chart;
  if (active >= n) {
    // The active chart is going away: hand over to the last one left.
    active = n - 1;
    force = true;
  }
  while (views.length > n) {
    const v = views.pop()!;
    engine.drop(v.id);
    v.destroy();
  }
  while (views.length < n) {
    const v = new ChartView(defaultMarket(views.length), structuredClone(ofOf(views.length)), viewEvents);
    views.push(v);
    // Charts before the dividers, so the first chart is the grid's first child.
    chartsEl.insertBefore(v.el, chartsEl.querySelector(".split"));
  }
  chartsEl.dataset.layout = String(n);
  const saved = state.splits?.[n];
  splits.set(n, saved && { cols: clampShare(saved.cols), rows: clampShare(saved.rows) });
  for (const b of layoutBar.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-pressed", String(Number(b.dataset.n) === n));
  activate(active, force);
  showActiveMarket();
}

for (const b of layoutBar.querySelectorAll<HTMLButtonElement>("button")) {
  b.onclick = () => {
    state.layout = Number(b.dataset.n);
    applyLayout();
    saveCharts();
  };
}

// ---------- indicator list ----------

function renderSide() {
  // The Indicators section, folded to its header (with a count) or open.
  const indFolded = state.collapsedSections?.includes("indicators") ?? false;
  $("ind-body").hidden = indFolded;
  const indToggle = $("ind-collapse");
  indToggle.setAttribute("aria-expanded", String(!indFolded));
  indToggle.title = indFolded ? "Show indicators" : "Collapse indicators";
  indToggle.querySelector(".sec-chevron")!.textContent = indFolded ? "▸" : "▾";
  const indSummary = $("ind-summary");
  indSummary.hidden = !indFolded;
  indSummary.textContent = `${state.indicators.length} on this chart`;
  const collapsed = state.sideCollapsed === true;
  layout.classList.toggle("side-collapsed", collapsed);
  side.inert = collapsed;
  sideToggle.setAttribute("aria-expanded", String(!collapsed));
  const n = state.indicators.length;
  sideToggle.textContent = collapsed && n ? `Watchlist & indicators (${n})` : "Watchlist & indicators";
  sideToggle.title = `${collapsed ? "Show" : "Hide"} the watchlist, order flow and indicators (\\)`;
}

function toggleSide() {
  const hadFocus = side.contains(document.activeElement);
  state.sideCollapsed = !state.sideCollapsed;
  save();
  renderSide();
  // Focus would be lost inside the hidden panel; hand it to the toggle.
  if (hadFocus || state.sideCollapsed) sideToggle.focus();
}

sideToggle.onclick = toggleSide;
$("side-close").onclick = toggleSide;
document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  if (e.key !== "\\" || e.metaKey || e.ctrlKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
  e.preventDefault();
  toggleSide();
});

function renderList() {
  renderSide();
  list.replaceChildren(
    ...state.indicators.map((ind) => {
      const r = rt(ind.key);
      const li = document.createElement("li");
      li.className = "ind" + (editing === ind.key ? " active" : "") + (ind.visible ? "" : " off");
      const name = document.createElement("button");
      name.className = "ind-name";
      name.textContent = r.title ?? firstTitle(ind.code);
      name.title = "Edit source and inputs";
      name.onclick = () => openEditor(ind.key);
      const meta = document.createElement("span");
      meta.className = "ind-meta";
      meta.textContent = r.error ? "error" : r.pending ? "computing…" : r.ms !== undefined ? `${r.ms.toFixed(0)}ms` : "…";
      if (r.error) meta.classList.add("bad");
      const eye = iconButton(ind.visible ? "Hide" : "Show", ind.visible ? "◉" : "○", () => {
        ind.visible = !ind.visible;
        if (!ind.visible) removeInd(ind.key);
        else runInd(ind);
        save();
        renderList();
      });
      const pane = document.createElement("button");
      pane.className = "pane-mode";
      pane.textContent = PANE_LABEL[ind.pane ?? "auto"];
      pane.title = "Draw in: auto (script's overlay setting) → own pane → price pane";
      pane.onclick = () => {
        ind.pane = PANE_NEXT[ind.pane ?? "auto"];
        save();
        removeInd(ind.key);
        if (ind.visible) runInd(ind);
        renderList();
      };
      const table = document.createElement("button");
      table.className = "pane-mode";
      table.textContent = ind.hideTables ? "table off" : "table";
      table.title = "Show or hide this indicator's dashboard table";
      // Only for scripts that draw tables; kept in the row (hidden) so columns line up.
      table.style.visibility = r.last?.tables.length || ind.hideTables ? "visible" : "hidden";
      table.onclick = () => {
        ind.hideTables = !ind.hideTables;
        save();
        redraw(ind);
        renderList();
      };
      const names = document.createElement("button");
      names.className = "pane-mode";
      names.textContent = ind.hideNames ? "names off" : "names";
      names.title = "Show or hide plot names on the price scale (values stay)";
      // Only for scripts with named plots; kept in the row (hidden) so columns line up.
      names.style.visibility = r.last?.plots.some((p) => p.title) || r.last?.ohlc.length || ind.hideNames ? "visible" : "hidden";
      names.onclick = () => {
        ind.hideNames = !ind.hideNames;
        save();
        redraw(ind);
        renderList();
      };
      const del = iconButton("Remove", "✕", () => removeIndicator(ind.key));
      li.append(name, meta, names, table, pane, eye, del);
      if (librarySync.get(ind.key) === "update-available") {
        const update = document.createElement("button");
        update.className = "link note";
        update.textContent = "A newer library version is available: update (keeps your inputs; replaces this script's code)";
        update.onclick = () => {
          if (!takeLibraryVersion(ind, LIBRARY)) return;
          librarySync.set(ind.key, "current");
          save();
          removeInd(ind.key);
          if (ind.visible) runInd(ind);
          if (editing === ind.key) codeArea.value = ind.code;
          renderList();
        };
        li.append(update);
      }
      if (r.error) li.append(note(r.error, "bad"));
      for (const w of r.warnings) li.append(note(w, "warn"));
      for (const n of r.notes) li.append(note(n, "info"));
      return li;
    }),
  );
}

function iconButton(label: string, glyph: string, onClick: () => void) {
  const b = document.createElement("button");
  b.className = "icon";
  b.textContent = glyph;
  b.title = label;
  b.setAttribute("aria-label", label);
  b.onclick = onClick;
  return b;
}
function note(text: string, kind: string) {
  const p = document.createElement("p");
  p.className = `note ${kind}`;
  p.textContent = text;
  return p;
}
const firstTitle = (code: string) => titleOf(code) ?? "Untitled";

function addIndicator(code: string, library?: string) {
  const ind: SavedIndicator = { key: newKey(), code, inputs: {}, visible: true, ...(library ? { library, libraryHash: fingerprint(code) } : {}) };
  state.indicators.push(ind);
  save();
  runInd(ind);
  openEditor(ind.key);
}

function removeIndicator(key: string) {
  // In place: state.indicators is the selected chart's list itself.
  const at = state.indicators.findIndex((i) => i.key === key);
  if (at >= 0) state.indicators.splice(at, 1);
  engine.forget(key);
  removeInd(key);
  runtime.delete(key);
  if (editing === key) closeEditor();
  save();
  renderList();
}

// ---------- editor ----------

function openEditor(key: string) {
  const ind = state.indicators.find((i) => i.key === key);
  if (!ind) return;
  // Editing needs the section open (New and Upload sit in its header).
  if (state.collapsedSections?.includes("indicators")) setCollapsed("indicators", false);
  editing = key;
  codeArea.value = ind.code;
  editor.hidden = false;
  renderInputs();
  renderEditorStatus();
  renderList();
}

function closeEditor() {
  editing = null;
  editor.hidden = true;
  renderList();
}

function renderEditorStatus() {
  const r = editing ? rt(editing) : undefined;
  edStatus.className = r?.error ? "bad" : "";
  edStatus.textContent = r?.error ?? (r?.ms !== undefined ? `ran in ${r.ms.toFixed(1)} ms` : "");
}

function renderInputs() {
  const ind = state.indicators.find((i) => i.key === editing);
  const metas = ind ? rt(ind.key).inputs.filter((m) => m.type !== "text_area") : [];
  inputsBox.replaceChildren();
  if (!ind || !metas.length) return;
  const head = document.createElement("h3");
  head.textContent = "Inputs";
  inputsBox.append(head);
  for (const meta of metas) {
    const label = document.createElement("label");
    label.className = "input-row";
    const span = document.createElement("span");
    span.textContent = meta.title ?? meta.name;
    const current = ind.inputs[meta.name] ?? meta.defval;
    let field: HTMLInputElement | HTMLSelectElement;
    if (meta.options?.length) {
      field = document.createElement("select");
      for (const o of meta.options) field.append(new Option(String(o), String(o), false, String(o) === String(current)));
    } else {
      field = document.createElement("input");
      if (meta.type === "bool") {
        field.type = "checkbox";
        field.checked = Boolean(current);
      } else if (meta.type === "int" || meta.type === "float") {
        field.type = "number";
        field.step = String(meta.step ?? (meta.type === "int" ? 1 : "any"));
        if (meta.minval !== undefined) field.min = String(meta.minval);
        if (meta.maxval !== undefined) field.max = String(meta.maxval);
        field.value = String(current);
      } else if (meta.type === "color") {
        field.type = "color";
        field.value = String(current).slice(0, 7);
      } else {
        field.value = String(current ?? "");
      }
    }
    field.onchange = () => {
      const f = field as HTMLInputElement;
      ind.inputs[meta.name] =
        meta.type === "bool" ? f.checked : meta.type === "int" || meta.type === "float" ? Number(f.value) : f.value;
      save();
      runInd(ind);
    };
    label.append(span, field);
    inputsBox.append(label);
  }
  const reset = document.createElement("button");
  reset.className = "link";
  reset.textContent = "Reset to defaults";
  reset.onclick = () => {
    ind.inputs = {};
    save();
    renderInputs();
    runInd(ind);
  };
  inputsBox.append(reset);
}

$("apply").onclick = () => {
  const ind = state.indicators.find((i) => i.key === editing);
  if (!ind) return;
  ind.code = codeArea.value;
  save();
  edStatus.textContent = "running…";
  runInd(ind);
};
codeArea.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") $("apply").click();
  if (e.key === "Tab") {
    e.preventDefault();
    codeArea.setRangeText("    ", codeArea.selectionStart, codeArea.selectionEnd, "end");
  }
});
$("close-ed").onclick = closeEditor;

function optgroup(label: string, items: { name: string }[], prefix: string) {
  const g = document.createElement("optgroup");
  g.label = label;
  g.append(...items.map((e, i) => new Option(e.name, `${prefix}${i}`)));
  return g;
}
examples.append(new Option("Add indicator…", ""), optgroup("Library", LIBRARY, "lib:"), optgroup("Examples", EXAMPLES, "ex:"));
examples.onchange = () => {
  const [kind, i] = examples.value.split(":");
  const picked = (kind === "lib" ? LIBRARY : EXAMPLES)[Number(i)];
  examples.value = "";
  if (picked) addIndicator(picked.code, kind === "lib" ? (picked as LibraryScript).id : undefined);
};
$("ind-collapse").onclick = () => {
  setCollapsed("indicators", !state.collapsedSections?.includes("indicators"));
  renderSide();
};
$("add").onclick = () => addIndicator(`//@version=6\nindicator("My indicator", overlay=true)\nplot(ta.sma(close, 20), "SMA")\n`);

async function addFiles(files: FileList | File[]) {
  for (const f of files) addIndicator(await f.text());
}
upload.onchange = () => {
  if (upload.files) void addFiles(upload.files);
  upload.value = "";
};
document.addEventListener("dragover", (e) => {
  e.preventDefault();
  document.body.classList.add("dropping");
});
document.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) document.body.classList.remove("dropping");
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  document.body.classList.remove("dropping");
  if (e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files);
});

// ---------- misc ----------

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(msg: string) {
  const el = $("toast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 4000);
}

setupTrenches($<HTMLButtonElement>("trenches-btn"), $("trenches-menu"));

const forecastScript = LIBRARY.find((l) => l.id.endsWith("/combined-forecast.pine"))!;
dailyWatch = new DailyWatch(engine, forecastScript.code, fingerprint(forecastScript.code), (symbol) => watchlist?.paintForecast(symbol));
divergenceScan = new DivergenceScan(engine, forecastScript.code, fingerprint(forecastScript.code), () => state.watchView === "divergence" && showDivergence(false));

/** Draw the Divergence tab and, with `scan`, compute what a new bar close made stale. */
function showDivergence(scan = true) {
  const symbols = watchlist?.list ?? [];
  // A timeframe no longer offered (15m) falls back to the default.
  const interval = SCAN_INTERVALS.some(([, s]) => s === state.divInterval) ? state.divInterval! : DEFAULT_INTERVAL;
  renderDivergence($("wl-divergence"), {
    scan: divergenceScan!,
    symbols,
    interval,
    onInterval: (i) => {
      state.divInterval = i;
      save();
      showDivergence();
    },
    onPick: (symbol, i) => setActiveMarket({ ...views[active].market, symbol, interval: i }),
  });
  if (scan) void divergenceScan!.refresh(symbols, interval);
}

/** The watchlist's Daily cell: forecast and sized position at the last daily close. */
function forecastCell(symbol: string) {
  const v: DailyForecast | undefined = dailyWatch?.get(symbol);
  if (!v) {
    const err = dailyWatch?.error(symbol);
    return { text: dailyWatch?.pending(symbol) ? "…" : "–", title: err ? `No daily forecast: ${err}` : "Daily forecast not computed yet", dir: "" as const };
  }
  const day = new Date(v.asOf * 1000).toISOString().slice(0, 10);
  const f = `${v.forecast >= 0 ? "+" : ""}${v.forecast.toFixed(1)}`;
  const pos = Number.isFinite(v.position) ? `${Math.round(v.position * 100)}%` : "–";
  const posNote = Number.isFinite(v.position)
    ? `long position ${pos} of capital: volatility-sized and long-only, aiming at 0 below a zero forecast, and moving only once the target is a quarter away, so it can trail a turn`
    : "no position yet: the strategy needs 500 daily bars before it holds one";
  return {
    text: `${f} ${pos}`,
    title: `Daily Combined Forecast at the ${day} close: ${f} on a -20 to +20 scale; ${posNote}.`,
    dir: (v.forecast > 0 ? "up" : v.forecast < 0 ? "down" : "") as "up" | "down" | "",
  };
}

watchlist = new Watchlist(
  $("watchlist"),
  state.watchlist ?? DEFAULT_WATCHLIST,
  // A click loads the ticker into the selected chart, keeping its timeframe.
  (symbol) => setActiveMarket({ ...views[active].market, symbol }),
  (symbols) => {
    state.watchlist = symbols;
    save();
    void dailyWatch?.refresh(symbols);
    if (state.watchView === "divergence") showDivergence();
  },
  // Every symbol box (header, chart headers, watchlist) searches the full list.
  setSymbolEntries,
  (n) => ($("wl-count").textContent = String(n)),
  forecastCell,
);
void dailyWatch.refresh(watchlist.list);
new WatchViews(
  $("wl-tabs"),
  { list: $("watchlist"), radar: $("wl-radar"), forecast: $("wl-forecast"), divergence: $("wl-divergence") },
  state.watchView ?? "list",
  (v) => {
    if (state.watchView === v) return;
    state.watchView = v;
    save();
  },
  (symbol) => setActiveMarket({ ...views[active].market, symbol }),
  knownSymbols,
  { divergence: showDivergence },
);
// A new daily close: recompute (cached values are kept per close).
setInterval(() => void dailyWatch?.refresh(watchlist!.list), 10 * 60_000);
setFavourites(() => state.watchlist ?? DEFAULT_WATCHLIST);
attachSymbolSearch(symbolInput, (s) => {
  symbolInput.value = s;
  $<HTMLFormElement>("sym-form").requestSubmit();
});
attachSymbolSearch(watchlist.input, (s) => {
  watchlist!.input.value = s;
  watchlist!.input.form!.requestSubmit();
});

// Charts last: building them renders the indicator list, which needs everything above.
applyLayout();
renderList();
