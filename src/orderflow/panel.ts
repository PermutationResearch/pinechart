// The Order flow section of the side panel: one card per tool. A card's header
// has the tool's name, a one-line summary of what it shows, and an on/off
// switch; opening the card shows only the options that matter now, and options
// the current chart can't use are disabled with the reason.

import { PERIOD_SECS } from "./avwap";
import { IMBALANCE_PRESETS, periodFits, summary, type OrderFlowSettings } from "./settings";

export interface PanelContext {
  /** The chart these settings belong to, e.g. "SOLUSDT 5m"; empty with one chart. */
  target: string;
  interval: number;
  /** Time of the oldest bar with footprint data, seconds. */
  coverageFrom?: number;
  /** Hyperliquid: no trade backfill, and older bars have no buy/sell split. */
  hyperliquid: boolean;
}

type Tool = keyof OrderFlowSettings;
const TOOLS: { id: Tool; name: string }[] = [
  { id: "footprint", name: "Footprint" },
  { id: "profile", name: "Volume profile" },
  { id: "vwap", name: "Trailing VWAP" },
  { id: "flow", name: "Delta / CVD" },
];

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const clock = (sec: number) => new Date(sec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export class OrderFlowPanel {
  private ctx: PanelContext = { target: "", interval: 60, hyperliquid: false };

  constructor(
    private root: HTMLElement,
    private s: OrderFlowSettings,
    private open: Set<Tool>,
    private onChange: (s: OrderFlowSettings) => void,
    private onOpen: (open: Tool[]) => void,
    /** The whole section folded to its header. */
    private collapsed = false,
    private onCollapse: (collapsed: boolean) => void = () => {},
  ) {
    this.render();
  }

  /** Show another chart's settings (the selected chart changed). */
  setSettings(s: OrderFlowSettings) {
    this.s = structuredClone(s);
    this.render();
  }

  /** Chart facts the panel depends on; re-renders only when they change what it shows. */
  setContext(ctx: PanelContext) {
    const before = JSON.stringify(this.ctx);
    this.ctx = ctx;
    if (JSON.stringify(ctx) !== before) this.render();
  }

  private change(mutate: (s: OrderFlowSettings) => void) {
    const next = structuredClone(this.s);
    mutate(next);
    this.s = next;
    this.render();
    this.onChange(structuredClone(next));
  }

  private render() {
    // Keep keyboard focus on the same control across the rebuild.
    const focusKey = (document.activeElement as HTMLElement | null)?.dataset?.key;
    const head = el("h2", "of-title");
    const fold = el("button", "sec-toggle");
    fold.type = "button";
    fold.dataset.key = "of-collapse";
    fold.setAttribute("aria-expanded", String(!this.collapsed));
    fold.title = this.collapsed ? "Show order flow" : "Collapse order flow";
    fold.append(el("span", "sec-chevron", this.collapsed ? "▸" : "▾"), "Order flow");
    fold.onclick = () => {
      this.collapsed = !this.collapsed;
      this.onCollapse(this.collapsed);
      this.render();
    };
    head.append(fold);
    if (this.ctx.target) head.append(el("span", "side-target", `on ${this.ctx.target}`));
    if (this.collapsed) {
      const on = TOOLS.filter((t) => this.s[t.id].on).map((t) => t.name);
      head.append(el("span", "sec-summary", on.length ? on.join(", ") : "all off"));
    }
    this.root.replaceChildren(head, ...(this.collapsed ? [] : TOOLS.map((t) => this.card(t.id, t.name))));
    if (focusKey) this.root.querySelector<HTMLElement>(`[data-key="${focusKey}"]`)?.focus();
  }

  private card(id: Tool, name: string): HTMLElement {
    const on = this.s[id].on;
    const body = this.body(id);
    const expandable = body !== null;
    const isOpen = expandable && this.open.has(id);
    const card = el("section", `of-card${on ? "" : " off"}`);

    const header = el("div", "of-card-head");
    const toggle = el("button", "of-card-toggle");
    toggle.type = "button";
    toggle.dataset.key = `${id}-open`;
    if (expandable) {
      toggle.setAttribute("aria-expanded", String(isOpen));
      toggle.onclick = () => {
        if (this.open.has(id)) this.open.delete(id);
        else this.open.add(id);
        this.onOpen([...this.open]);
        this.render();
      };
    } else toggle.disabled = true;
    toggle.append(el("span", "of-chevron", expandable ? (isOpen ? "▾" : "▸") : ""), el("span", "of-name", name), el("span", "of-summary", summary(id, this.s, this.ctx.interval)));

    const sw = el("button", "of-switch");
    sw.type = "button";
    sw.dataset.key = `${id}-on`;
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(on));
    sw.setAttribute("aria-label", `${name} ${on ? "on" : "off"}`);
    sw.onclick = () => this.change((s) => void (s[id].on = !s[id].on));
    header.append(toggle, sw);
    card.append(header);
    if (isOpen && body) card.append(body);
    return card;
  }

  private body(id: Tool): HTMLElement | null {
    const box = el("div", "of-card-body");
    const s = this.s;
    switch (id) {
      case "footprint": {
        const f = s.footprint;
        box.append(
          this.row("Show", this.segmented(`fp-show`, [["bidask", "Bid × Ask"], ["delta", "Delta"], ["volume", "Volume"]], f.show, (v) => this.change((n) => void (n.footprint.show = v)))),
          this.row("Draw as", this.segmented(`fp-style`, [["numbers", "Numbers"], ["bars", "Bars"]], f.style, (v) => this.change((n) => void (n.footprint.style = v)))),
          this.row("Candles", this.segmented(`fp-candles`, [["beside", "Beside"], ["replace", "Replaced"]], f.candles, (v) => this.change((n) => void (n.footprint.candles = v))), "Replaced: the cells are the bar, with its open-to-close body outlined."),
          this.row("Highlight", this.check(`fp-poc`, "Busiest price in each bar", f.poc, (v) => this.change((n) => void (n.footprint.poc = v)))),
          this.row(
            "Imbalances",
            this.segmented(`fp-imb`, IMBALANCE_PRESETS.map((r) => [String(r), r ? `${r}×` : "Off"] as [string, string]), String(f.imbalance), (v) => this.change((n) => void (n.footprint.imbalance = Number(v)))),
            "One side at least this many times the other side one price away (diagonal). Three in a row are marked as a stack.",
          ),
        );
        if (f.imbalance > 0) box.append(this.row("Min volume", this.number(`fp-min`, f.minVolume, (v) => this.change((n) => void (n.footprint.minVolume = v))), "Volume a side needs before it can count as an imbalance."));
        const { coverageFrom, hyperliquid, interval } = this.ctx;
        const since = coverageFrom === undefined ? "No trades yet." : `Data from ${clock(coverageFrom)}${hyperliquid ? " (live trades only)" : " (first hour backfilled)"}.`;
        box.append(el("p", "of-note", interval >= 14_400 ? `${since} Few bars have data at this timeframe; 1h and under works best.` : since));
        return box;
      }
      case "profile":
        box.append(el("p", "of-note", "Volume at each price across every bar on screen, with the busiest price (yellow) and the 70% value area (brighter). Bars with footprint data count their exact volume per price. Older bars are estimated from finer bars (1-minute where the view allows, up to 1h when zoomed far out), each spread over its own high-low range; a bar with no finer data spreads over its own range."));
        return box;
      case "vwap": {
        const v = s.vwap;
        const chips = el("div", "of-chips");
        for (const [p, label] of [["D", "Day"], ["W", "Week"], ["M", "Month"]] as const) {
          const fits = periodFits(p, this.ctx.interval);
          chips.append(
            this.chip(`vwap-${p}`, label, v[p], (val) => this.change((n) => void (n.vwap[p] = val)), fits ? undefined : `A ${label.toLowerCase()} VWAP needs bars shorter than a ${label.toLowerCase()} (${PERIOD_SECS[p] / 86_400} d).`),
          );
        }
        box.append(
          this.row("Periods", chips, "Anchored at the period's high (▼) and low (▲) so far; moves the moment a new extreme prints. Last period's lines (′) run until price touches them."),
          this.row("Bands", this.segmented(`vwap-bands`, [["0", "None"], ["1", "±1σ"], ["2", "±1–2σ"], ["3", "±1–3σ"]], String(v.bands), (b) => this.change((n) => void (n.vwap.bands = Number(b))))),
          this.row("History", this.check(`vwap-trail`, "Keep lines of earlier anchors", v.trail, (t) => this.change((n) => void (n.vwap.trail = t)))),
        );
        return box;
      }
      case "flow": {
        const f = s.flow;
        const chips = el("div", "of-chips");
        chips.append(
          this.chip("flow-delta", "Delta", f.delta, (v) => this.change((n) => void (n.flow.delta = v))),
          this.chip("flow-cvd", "CVD", f.cvd, (v) => this.change((n) => void (n.flow.cvd = v))),
          this.chip("flow-count", "Trades", f.count, (v) => this.change((n) => void (n.flow.count = v))),
        );
        box.append(this.row("Show", chips, "Delta: taker buy minus sell volume per bar. CVD: its running total. Trades: fills per bar, in their own pane."));
        if (f.cvd) box.append(this.row("CVD resets", this.segmented("flow-reset", [["day", "Daily"], ["week", "Weekly"], ["none", "Never"]], f.reset, (r) => this.change((n) => void (n.flow.reset = r)))));
        if (this.ctx.hyperliquid) box.append(el("p", "of-note", "Older Hyperliquid bars have no buy/sell split, so their delta reads 0."));
        return box;
      }
    }
  }

  private row(label: string, control: HTMLElement, help?: string): HTMLElement {
    const r = el("div", "of-row");
    const l = el("span", "of-label", label);
    if (help) l.title = help;
    r.append(l, control);
    return r;
  }

  private segmented<T extends string>(key: string, options: [T, string][], value: string, set: (v: T) => void): HTMLElement {
    const g = el("div", "of-seg");
    g.setAttribute("role", "radiogroup");
    for (const [v, label] of options) {
      const b = el("button", undefined, label);
      b.type = "button";
      b.dataset.key = `${key}-${v}`;
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(v === value));
      b.onclick = () => v !== value && set(v);
      g.append(b);
    }
    return g;
  }

  private chip(key: string, label: string, on: boolean, set: (v: boolean) => void, disabledWhy?: string): HTMLElement {
    const b = el("button", "of-chip", label);
    b.type = "button";
    b.dataset.key = key;
    b.setAttribute("aria-pressed", String(on));
    if (disabledWhy) {
      b.disabled = true;
      b.title = disabledWhy;
    }
    b.onclick = () => set(!on);
    return b;
  }

  private check(key: string, label: string, on: boolean, set: (v: boolean) => void): HTMLElement {
    const l = el("label", "of-check");
    const i = el("input");
    i.type = "checkbox";
    i.checked = on;
    i.dataset.key = key;
    i.onchange = () => set(i.checked);
    l.append(i, document.createTextNode(` ${label}`));
    return l;
  }

  private number(key: string, value: number, set: (v: number) => void): HTMLElement {
    const i = el("input", "of-number");
    i.type = "number";
    i.min = "0";
    i.step = "any";
    i.value = String(value);
    i.dataset.key = key;
    i.onchange = () => set(Number.isFinite(i.valueAsNumber) && i.valueAsNumber >= 0 ? i.valueAsNumber : 0);
    return i;
  }
}
