// Order-flow settings, grouped per tool the way the side panel shows them:
// each tool has an on/off switch that keeps its options, so switching it back
// on restores what was set. Older saved settings (one flat object) migrate.

import { PERIOD_SECS, type Period } from "./avwap";
import type { CvdReset } from "./delta";

export interface FootprintSettings {
  on: boolean;
  /** numbers: equal cells with volumes printed. bars: horizontal bars sized by volume. */
  style: "numbers" | "bars";
  /** bidask: sell and buy side by side; delta: buy - sell; volume: buy + sell. */
  show: "bidask" | "delta" | "volume";
  /** beside: a thin candle left of the cells. replace: the cells are the bar, body outlined. */
  candles: "beside" | "replace";
  /** Outline each bar's busiest price. */
  poc: boolean;
  /** Diagonal imbalance ratio; 0 = off. */
  imbalance: number;
  /** Least volume a side needs before it can count as an imbalance. */
  minVolume: number;
}

export interface OrderFlowSettings {
  footprint: FootprintSettings;
  /** Volume profile of the bars on screen, with its point of control and 70% value area. */
  profile: { on: boolean };
  vwap: { on: boolean; D: boolean; W: boolean; M: boolean; bands: number; trail: boolean };
  /** Pane under price: delta bars and CVD line; trade count in its own pane. */
  flow: { on: boolean; delta: boolean; cvd: boolean; count: boolean; reset: CvdReset };
}

export const DEFAULT_ORDERFLOW: OrderFlowSettings = {
  footprint: { on: true, style: "numbers", show: "bidask", candles: "beside", poc: true, imbalance: 3, minVolume: 0 },
  profile: { on: false },
  vwap: { on: true, D: true, W: false, M: false, bands: 0, trail: false },
  flow: { on: true, delta: true, cvd: true, count: false, reset: "day" },
};

/** Imbalance ratios offered in the panel (0 = off). */
export const IMBALANCE_PRESETS = [0, 2, 3, 4, 5, 10] as const;

type Loose = Record<string, unknown> | undefined;
const obj = (v: unknown): Loose => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const num = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
const pick = <T extends string>(v: unknown, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);

/** Settings from storage, whatever version wrote them; unknown or bad values fall back to defaults. */
export function migrateOrderFlow(saved: unknown): OrderFlowSettings {
  const d = DEFAULT_ORDERFLOW;
  const s = obj(saved) ?? {};
  // Version 1 was flat: footprint was "off" | "cluster" | "profile".
  if (typeof s.footprint === "string") {
    const av = obj(s.avwap) ?? {};
    const fl = obj(s.flow) ?? {};
    const vwap = { D: bool(av.D, d.vwap.D), W: bool(av.W, d.vwap.W), M: bool(av.M, d.vwap.M) };
    const flow = { delta: bool(fl.delta, d.flow.delta), cvd: bool(fl.cvd, d.flow.cvd), count: bool(fl.count, d.flow.count) };
    return {
      footprint: {
        on: s.footprint !== "off",
        style: s.footprint === "profile" ? "bars" : "numbers",
        show: ({ standard: "bidask", delta: "delta", volume: "volume" } as const)[pick(s.mode, ["standard", "delta", "volume"] as const, "standard")],
        candles: pick(s.candles, ["beside", "replace"] as const, d.footprint.candles),
        poc: bool(s.poc, d.footprint.poc),
        imbalance: num(s.imbalance, d.footprint.imbalance),
        minVolume: num(s.minVolume, d.footprint.minVolume),
      },
      profile: { on: bool(s.profile, d.profile.on) },
      vwap: { on: vwap.D || vwap.W || vwap.M, ...vwap, bands: num(av.bands, d.vwap.bands), trail: bool(av.trail, d.vwap.trail) },
      flow: { on: flow.delta || flow.cvd || flow.count, ...flow, reset: pick(fl.reset, ["day", "week", "none"] as const, d.flow.reset) },
    };
  }
  const fp = obj(s.footprint) ?? {};
  const pr = obj(s.profile) ?? {};
  const vw = obj(s.vwap) ?? {};
  const fl = obj(s.flow) ?? {};
  return {
    footprint: {
      on: bool(fp.on, d.footprint.on),
      style: pick(fp.style, ["numbers", "bars"] as const, d.footprint.style),
      show: pick(fp.show, ["bidask", "delta", "volume"] as const, d.footprint.show),
      candles: pick(fp.candles, ["beside", "replace"] as const, d.footprint.candles),
      poc: bool(fp.poc, d.footprint.poc),
      imbalance: num(fp.imbalance, d.footprint.imbalance),
      minVolume: num(fp.minVolume, d.footprint.minVolume),
    },
    profile: { on: bool(pr.on, d.profile.on) },
    vwap: {
      on: bool(vw.on, d.vwap.on),
      D: bool(vw.D, d.vwap.D),
      W: bool(vw.W, d.vwap.W),
      M: bool(vw.M, d.vwap.M),
      bands: Math.min(3, Math.round(num(vw.bands, d.vwap.bands))),
      trail: bool(vw.trail, d.vwap.trail),
    },
    flow: {
      on: bool(fl.on, d.flow.on),
      delta: bool(fl.delta, d.flow.delta),
      cvd: bool(fl.cvd, d.flow.cvd),
      count: bool(fl.count, d.flow.count),
      reset: pick(fl.reset, ["day", "week", "none"] as const, d.flow.reset),
    },
  };
}

/** A VWAP period can trail only when it spans more than one bar. */
export const periodFits = (p: Period, interval: number) => PERIOD_SECS[p] > interval;

/** Periods the chart actually draws. */
export function vwapPeriods(s: OrderFlowSettings, interval: number): Period[] {
  return s.vwap.on ? (["D", "W", "M"] as const).filter((p) => s.vwap[p] && periodFits(p, interval)) : [];
}

/** Panes the chart actually draws under price. */
export function flowPanes(s: OrderFlowSettings) {
  const on = s.flow.on;
  return { delta: on && s.flow.delta, cvd: on && s.flow.cvd, count: on && s.flow.count, reset: s.flow.reset };
}

const SHOW = { bidask: "Bid × Ask", delta: "Delta", volume: "Volume" } as const;
const PERIOD = { D: "Day", W: "Week", M: "Month" } as const;

/** The one-line summary next to each tool's name in the panel. */
export function summary(tool: keyof OrderFlowSettings, s: OrderFlowSettings, interval: number): string {
  if (!s[tool].on) return "off";
  switch (tool) {
    case "footprint": {
      const f = s.footprint;
      const parts: string[] = [SHOW[f.show], f.style === "bars" ? "bars" : "numbers", f.candles === "replace" ? "replaces candles" : "candle beside"];
      if (f.imbalance > 0) parts.push(`imbalance ${f.imbalance}×`);
      return parts.join(" · ");
    }
    case "profile":
      return "all bars on screen · 70% value area";
    case "vwap": {
      const chosen = (["D", "W", "M"] as const).filter((p) => s.vwap[p]);
      if (!chosen.length) return "no period picked";
      const drawn = vwapPeriods(s, interval);
      const names = chosen.map((p) => (drawn.includes(p) ? PERIOD[p] : `${PERIOD[p]} (n/a here)`));
      return [names.join(", "), s.vwap.bands ? `±${s.vwap.bands}σ` : ""].filter(Boolean).join(" · ");
    }
    case "flow": {
      const f = s.flow;
      const shown = [f.delta && "Delta", f.cvd && "CVD", f.count && "Trades"].filter(Boolean);
      if (!shown.length) return "nothing picked";
      return [shown.join(" + "), f.cvd ? { day: "CVD resets daily", week: "CVD resets weekly", none: "CVD never resets" }[f.reset] : ""].filter(Boolean).join(" · ");
    }
  }
}
