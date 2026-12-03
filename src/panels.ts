// One chart on screen. Every slot of the layout is a ChartView with its own
// symbol, interval, core connection, order-flow layer and copy of the Pine
// indicators. One of them is the active chart, the one the toolbar works on;
// clicking a chart makes it active, and nothing on any chart changes or moves
// when that happens. The swap button exchanges a chart's market with the first slot (the
// big one in the three-chart layout) and makes that slot active.

import { PriceChart } from "./chart";
import { CoreClient, INTERVALS, type Candle, type LiveBar } from "./core";
import type { OrderFlowSettings } from "./orderflow/settings";
import { minIntervalFor, normalizeSymbol } from "./symbols";
import { attachSymbolSearch } from "./symbolsearch";

export interface PanelMarket {
  symbol: string;
  interval: number;
}

export interface ViewEvents {
  /** Bars arrived; `fresh` when they are for a new market (not a reconnect). */
  onSnapshot(view: ChartView, bars: Candle[], fresh: boolean): void;
  onBar(view: ChartView, update: LiveBar): void;
  onStatus(view: ChartView, status: "connecting" | "live" | "down", detail?: string): void;
  /** The user clicked into this chart. */
  onActivate(view: ChartView): void;
  /** The market changed from this chart's own header. */
  onChange(view: ChartView): void;
  onSwap(view: ChartView): void;
}

let nextId = 0;

const precisionFor = (price: number) => Math.min(8, Math.max(2, Math.ceil(-Math.log10(price || 1)) + 4));

export class ChartView {
  /** Names this chart's series in the Pine workers. */
  readonly id = `chart-${++nextId}`;
  readonly el: HTMLElement;
  readonly chart: PriceChart;
  /** The chart's bars, kept current with live updates. */
  bars: Candle[] = [];
  status: "connecting" | "live" | "down" = "connecting";
  statusDetail?: string;
  private client: CoreClient;
  private symbolInput: HTMLInputElement;
  private intervalSelect: HTMLSelectElement;
  private refit = true;
  private orderflow: OrderFlowSettings;

  constructor(
    public market: PanelMarket,
    orderflow: OrderFlowSettings,
    private events: ViewEvents,
  ) {
    this.orderflow = orderflow;
    this.el = document.createElement("div");
    this.el.className = "chart chart-view";
    const head = document.createElement("div");
    head.className = "pane-head";

    const form = document.createElement("form");
    this.symbolInput = document.createElement("input");
    this.symbolInput.className = "pane-sym";
    this.symbolInput.spellcheck = false;
    this.symbolInput.autocomplete = "off";
    this.symbolInput.setAttribute("aria-label", "Chart symbol");
    form.append(this.symbolInput);
    attachSymbolSearch(this.symbolInput, (s) => {
      this.symbolInput.value = s;
      form.requestSubmit();
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const s = normalizeSymbol(this.symbolInput.value);
      if (!s) return void (this.symbolInput.value = this.market.symbol);
      this.symbolInput.blur();
      this.setMarket({ ...this.market, symbol: s });
      this.events.onChange(this);
    };

    this.intervalSelect = document.createElement("select");
    this.intervalSelect.className = "pane-int";
    this.intervalSelect.setAttribute("aria-label", "Chart interval");
    for (const [label, secs] of INTERVALS) this.intervalSelect.add(new Option(label, String(secs)));
    this.intervalSelect.onchange = () => {
      this.setMarket({ ...this.market, interval: Number(this.intervalSelect.value) });
      this.events.onChange(this);
    };

    const swap = document.createElement("button");
    swap.className = "icon pane-swap";
    swap.type = "button";
    swap.textContent = "⇄";
    swap.title = "Swap with the first chart";
    swap.setAttribute("aria-label", "Swap with the first chart");
    swap.onclick = (e) => {
      e.stopPropagation();
      this.events.onSwap(this);
    };

    head.append(form, this.intervalSelect, swap);
    const body = document.createElement("div");
    body.className = "pane-body";
    this.el.append(head, body);
    // Any press inside the chart (header, canvas, scales) makes it the one you work on.
    this.el.addEventListener("pointerdown", () => this.events.onActivate(this), { capture: true });
    this.el.addEventListener("focusin", () => this.events.onActivate(this));

    this.chart = new PriceChart(body);
    this.applyOrderFlow();
    this.client = new CoreClient({
      onSnapshot: (bars) => {
        const fresh = this.refit;
        this.bars = bars;
        this.chart.setCandles(bars, precisionFor(bars.at(-1)?.close ?? 1), this.market.interval, this.market.symbol);
        if (this.refit) this.chart.resetView();
        this.refit = false;
        this.events.onSnapshot(this, bars, fresh);
      },
      onBar: (update) => {
        const last = this.bars[this.bars.length - 1];
        if (last && last.time === update.bar.time) this.bars[this.bars.length - 1] = update.bar;
        else this.bars.push(update.bar);
        this.chart.updateCandle(update.bar);
        this.events.onBar(this, update);
      },
      onFootprint: (s) => {
        if (s.interval !== this.market.interval) return;
        this.chart.orderflow.store.setSnapshot(s);
        this.chart.orderflow.footprintChanged();
      },
      onLevel: (u) => {
        this.chart.orderflow.store.apply(u);
        this.chart.orderflow.footprintChanged();
      },
      onStatus: (status, detail) => {
        this.status = status;
        this.statusDetail = detail;
        this.el.dataset.state = status;
        this.events.onStatus(this, status, detail);
      },
    });
    this.setMarket(market);
  }

  setMarket(m: PanelMarket) {
    // Hyperliquid has no candles under 1 minute.
    this.market = { symbol: m.symbol, interval: Math.max(m.interval, minIntervalFor(m.symbol)) };
    this.symbolInput.value = this.market.symbol;
    this.intervalSelect.value = String(this.market.interval);
    this.refit = true;
    this.bars = [];
    this.chart.orderflow.store.clear();
    this.client.subscribe(this.market.symbol, this.market.interval);
  }

  setActive(active: boolean) {
    this.el.classList.toggle("active", active);
  }

  setOrderFlow(s: OrderFlowSettings) {
    this.orderflow = s;
    this.applyOrderFlow();
  }

  private applyOrderFlow() {
    this.chart.setOrderFlow(this.orderflow);
  }

  destroy() {
    this.client.close();
    this.chart.chart.remove();
    this.el.remove();
  }
}
