// Order-flow drawing on the price pane: footprint clusters, a visible-range
// volume profile and trailing anchored VWAPs, as one series primitive on the
// candles. Data changes (each trade's level update, each bar update) only mark
// the layer dirty; the work happens once per painted frame, for visible bars.

import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  SeriesAttachedParameter,
  SeriesType,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import type { Candle } from "../core";
import { trailingAvwaps, type AvwapLine, type Period } from "./avwap";
import { DEFAULT_ORDERFLOW, vwapPeriods, type OrderFlowSettings } from "./settings";
import { FootprintStore, imbalances, pocIndex, rebin, rowFactor, stacked, valueArea, type Row } from "./footprint";
import { IntrabarSource } from "./intrabar";
import { buildProfile, niceStep, type ProfileBar } from "./profile";

type Target = Parameters<IPrimitivePaneRenderer["draw"]>[0];
type Ctx = CanvasRenderingContext2D;

/** Volume-profile row height, px. */
const PROFILE_ROW = 4;
/** Narrowest bar slot (px) that gets footprint cells; narrower bars are plain candles. */
const MIN_SLOT = 4;
/** Below this slot width there is no room for a candle beside the cells, so the
 * bar is drawn as in replace mode. */
const BESIDE_SLOT = 16;
/** Rows shorter than this merge into coarser rows. */
const MIN_ROW = 5;
/** Rows are coarsened to this height when the slot is wide enough for numbers. */
const TEXT_ROW = 13;
const TEXT_SLOT = 28;
/** Font sizes tried for cell numbers, largest first. */
const FONT_MAX = 11;
const FONT_MIN = 8;

/**
 * Largest font size at which every label fits its cell, or null to print none.
 * A label pair is split across the two halves of the cell (sell | buy); a single
 * label is centred. `measure` gives a string's width at a font size.
 */
export function cellFontPx(rowH: number, width: number, labels: [string, string?][], measure: (text: string, px: number) => number): number | null {
  for (let px = Math.min(FONT_MAX, Math.floor(rowH - 2)); px >= FONT_MIN; px--) {
    const fits = labels.every(([a, b]) =>
      b === undefined ? measure(a, px) <= width - 4 : measure(a, px) <= width / 2 - 4 && measure(b, px) <= width / 2 - 4,
    );
    if (fits) return px;
  }
  return null;
}

export function fmtQty(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  if (a >= 10) return v.toFixed(0);
  if (a >= 1) return v.toFixed(1);
  if (a === 0) return "0";
  return v.toPrecision(2).replace(/^(-?)0\./, "$1.");
}

function rgba(color: string, alpha: number): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }
  const m = /^rgba?\(([^,]+),([^,]+),([^,)]+)/.exec(color.replace(/\s/g, ""));
  return m ? `rgba(${m[1]},${m[2]},${m[3]},${alpha})` : color;
}

export class OrderFlowLayer implements ISeriesPrimitive<Time> {
  readonly store = new FootprintStore();
  settings: OrderFlowSettings = structuredClone(DEFAULT_ORDERFLOW);
  private bars: Candle[] = [];
  private interval = 60;
  private symbol = "";
  /** Finer bars for the profile's estimate where there is no footprint. */
  private intrabar = new IntrabarSource(() => this.requestUpdate?.());
  private chart?: IChartApi;
  private series?: ISeriesApi<SeriesType>;
  private requestUpdate?: () => void;
  private avwap: AvwapLine[] = [];
  private avwapStale = true;
  /** Time spent computing the trailing VWAPs at the last change, ms. */
  avwapMs = 0;

  private readonly below: IPrimitivePaneView = { zOrder: () => "bottom", renderer: () => ({ draw: (t) => this.drawBelow(t) }) };
  private readonly above: IPrimitivePaneView = { zOrder: () => "top", renderer: () => ({ draw: (t) => this.drawAbove(t) }) };

  constructor(private colors: { up: string; down: string; text: string; poc: string }) {}

  attached({ chart, series, requestUpdate }: SeriesAttachedParameter<Time>) {
    this.chart = chart;
    this.series = series;
    this.requestUpdate = requestUpdate;
  }

  detached() {
    this.chart = this.series = this.requestUpdate = undefined;
  }

  paneViews() {
    return [this.below, this.above];
  }

  /** The candles' own array: the layer reads it, never changes it. */
  setBars(bars: Candle[], interval: number, symbol: string) {
    this.bars = bars;
    this.interval = interval;
    this.symbol = symbol;
    this.changed(true);
  }

  barChanged() {
    this.changed(true);
  }

  footprintChanged() {
    this.changed(false);
  }

  setSettings(s: OrderFlowSettings) {
    this.settings = s;
    this.changed(true);
  }

  /** Candles are drawn here (thin, beside the cells) while the footprint is on. */
  get drawsCandles() {
    return this.settings.footprint.on;
  }

  private changed(barsChanged: boolean) {
    if (barsChanged) this.avwapStale = true;
    this.requestUpdate?.();
  }

  private periods(): Period[] {
    return vwapPeriods(this.settings, this.interval);
  }

  private visible(): [number, number] | null {
    const range = this.chart?.timeScale().getVisibleLogicalRange();
    if (!range || !this.bars.length) return null;
    const from = Math.max(0, Math.floor(range.from));
    const to = Math.min(this.bars.length - 1, Math.ceil(range.to));
    return from <= to ? [from, to] : null;
  }

  private drawBelow(target: Target) {
    const { chart, series } = this;
    if (!chart || !series) return;
    const vis = this.visible();
    if (!vis) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      if (this.settings.profile.on) this.drawProfile(ctx, vis, mediaSize.width, mediaSize.height);
      if (this.drawsCandles) this.drawFootprint(ctx, vis);
    });
  }

  private drawAbove(target: Target) {
    if (!this.chart || !this.series || !this.periods().length) return;
    if (this.avwapStale) {
      const t0 = performance.now();
      this.avwap = trailingAvwaps(this.bars, this.periods(), this.settings.vwap.trail);
      this.avwapMs = performance.now() - t0;
      this.avwapStale = false;
    }
    target.useMediaCoordinateSpace(({ context: ctx }) => this.drawAvwap(ctx));
  }

  /** Pixel height of one base footprint level at the current price scale. */
  private levelPx(): number {
    const { series, store } = this;
    const last = this.bars[this.bars.length - 1];
    if (!series || !last || !(store.bin > 0)) return 0;
    const a = series.priceToCoordinate(last.close);
    const b = series.priceToCoordinate(last.close + store.bin);
    return a === null || b === null ? 0 : Math.abs(a - b);
  }

  private y(price: number): number | null {
    return this.series!.priceToCoordinate(price);
  }

  private drawFootprint(ctx: Ctx, [from, to]: [number, number]) {
    const ts = this.chart!.timeScale();
    const slot = ts.options().barSpacing;
    const { up, down, text, poc } = this.colors;
    const f = this.settings.footprint;
    const bin = this.store.bin;
    const cellsFit = slot >= MIN_SLOT && bin > 0;
    const levelPx = this.levelPx();
    const wantText = f.style === "numbers" && slot >= TEXT_SLOT;
    const factor = rowFactor(levelPx, wantText ? TEXT_ROW : MIN_ROW);
    const rowH = factor * levelPx;
    const replace = f.candles === "replace" || slot < BESIDE_SLOT;
    const half = Math.max(0.5, slot * 0.46);

    // First pass: geometry and rows of every visible bar.
    const drawn: { bar: Candle; x: number; rows: Row[] | null }[] = [];
    for (let i = from; i <= to; i++) {
      const bar = this.bars[i];
      const x = ts.timeToCoordinate(bar.time as UTCTimestamp);
      if (x === null) continue;
      const fp = cellsFit ? this.store.get(bar.time) : undefined;
      drawn.push({ bar, x, rows: fp && fp.levels.size ? rebin(fp, factor) : null });
    }

    // One font for all visible bars: the largest at which every number fits.
    const left0 = replace ? -half : -half + 6;
    const width = half - left0;
    let fontPx: number | null = null;
    if (wantText && rowH >= FONT_MIN + 2) {
      const labels: [string, string?][] = [];
      for (const d of drawn) for (const r of d.rows ?? []) labels.push(this.cellLabels(r));
      const charW = new Map<number, number>();
      const measure = (t: string, px: number) => {
        if (!charW.has(px)) {
          ctx.font = `${px}px ui-monospace, monospace`;
          charW.set(px, ctx.measureText("0").width);
        }
        return t.length * charW.get(px)!;
      };
      fontPx = labels.length ? cellFontPx(rowH, width, labels, measure) : null;
    }
    ctx.font = `${fontPx ?? FONT_MIN}px ui-monospace, monospace`;
    ctx.textBaseline = "middle";

    for (const { bar, x, rows } of drawn) {
      const rising = bar.close >= bar.open;
      const yh = this.y(bar.high), yl = this.y(bar.low), yo = this.y(bar.open), yc = this.y(bar.close);
      if (yh === null || yl === null || yo === null || yc === null) continue;
      const color = rising ? up : down;
      if (!rows) {
        // No footprint for this bar (before coverage, or too zoomed out): a normal candle.
        const bw = Math.max(1, Math.min(slot * 0.7, 13));
        ctx.fillStyle = color;
        ctx.fillRect(Math.round(x), yh, 1, Math.max(1, yl - yh));
        ctx.fillRect(Math.round(x - bw / 2), Math.min(yo, yc), bw, Math.max(1, Math.abs(yc - yo)));
        continue;
      }
      const left = x + left0;
      if (!replace) {
        // Thin candle on the left of the slot: wick plus a narrow body.
        const cx = x - half + 2;
        ctx.fillStyle = color;
        ctx.fillRect(Math.round(cx), yh, 1, Math.max(1, yl - yh));
        ctx.fillRect(Math.round(cx - 1), Math.min(yo, yc), 3, Math.max(1, Math.abs(yc - yo)));
      }
      this.drawBarCells(ctx, rows, factor, bin, left, width, fontPx !== null, up, down, text);
      if (replace) {
        // The cells are the bar; outline its open-to-close body.
        ctx.strokeStyle = color;
        ctx.lineWidth = slot >= 10 ? 1.5 : 1;
        ctx.strokeRect(left - 0.5, Math.min(yo, yc) - 0.5, width + 1, Math.max(1, Math.abs(yc - yo)) + 1);
      }
      if (f.poc && slot >= 6) {
        const p = pocIndex(rows);
        const top = this.y((rows[p].idx + 1) * factor * bin);
        const bot = this.y(rows[p].idx * factor * bin);
        if (top !== null && bot !== null) {
          ctx.strokeStyle = poc;
          ctx.lineWidth = 1;
          ctx.strokeRect(left + 0.5, top + 0.5, width - 1, Math.max(1, bot - top - 1));
        }
      }
      if (f.imbalance > 0 && slot >= 8) this.drawImbalances(ctx, rows, factor, bin, left, width, up, down, slot >= BESIDE_SLOT);
    }
  }

  /** The numbers a cell prints in the current mode: [sell, buy] or [one value]. */
  private cellLabels(r: Row): [string, string?] {
    const m = this.settings.footprint.show;
    if (m === "bidask") return [fmtQty(r.sell), fmtQty(r.buy)];
    return [fmtQty(m === "delta" ? r.buy - r.sell : r.buy + r.sell)];
  }

  private drawBarCells(ctx: Ctx, rows: Row[], factor: number, bin: number, left: number, width: number, numbers: boolean, up: string, down: string, text: string) {
    const f = this.settings.footprint;
    let maxBuy = 0, maxSell = 0, maxTotal = 0, maxDelta = 0;
    for (const r of rows) {
      maxBuy = Math.max(maxBuy, r.buy);
      maxSell = Math.max(maxSell, r.sell);
      maxTotal = Math.max(maxTotal, r.buy + r.sell);
      maxDelta = Math.max(maxDelta, Math.abs(r.buy - r.sell));
    }
    const mid = left + width / 2;
    const gap = width >= 6 ? 0.5 : 0;
    for (const r of rows) {
      const top = this.y((r.idx + 1) * factor * bin);
      const bot = this.y(r.idx * factor * bin);
      if (top === null || bot === null) continue;
      const h = Math.max(1, bot - top - (bot - top > 4 ? 1 : 0));
      const yMid = top + (bot - top) / 2;
      const delta = r.buy - r.sell;
      if (f.style === "numbers") {
        if (f.show === "bidask") {
          ctx.fillStyle = rgba(down, 0.12 + 0.6 * (maxSell ? r.sell / maxSell : 0));
          ctx.fillRect(left, top, width / 2 - gap, h);
          ctx.fillStyle = rgba(up, 0.12 + 0.6 * (maxBuy ? r.buy / maxBuy : 0));
          ctx.fillRect(mid + gap, top, width / 2 - gap, h);
        } else {
          const share = f.show === "delta" ? (maxDelta ? Math.abs(delta) / maxDelta : 0) : maxTotal ? (r.buy + r.sell) / maxTotal : 0;
          ctx.fillStyle = rgba(f.show === "volume" ? text : delta >= 0 ? up : down, 0.1 + 0.6 * share);
          ctx.fillRect(left, top, width, h);
        }
        if (numbers) {
          ctx.fillStyle = text;
          const [a, b] = this.cellLabels(r);
          if (b !== undefined) {
            ctx.textAlign = "right";
            ctx.fillText(a, mid - 3, yMid);
            ctx.textAlign = "left";
            ctx.fillText(b, mid + 3, yMid);
          } else {
            ctx.textAlign = "center";
            ctx.fillText(a, mid, yMid);
          }
        }
      } else {
        // Profile: bars sized by volume.
        if (f.show === "bidask") {
          const scale = Math.max(maxBuy, maxSell) || 1;
          ctx.fillStyle = rgba(down, 0.75);
          const ws = (width / 2) * (r.sell / scale);
          ctx.fillRect(mid - ws, top, ws, h);
          ctx.fillStyle = rgba(up, 0.75);
          ctx.fillRect(mid, top, (width / 2) * (r.buy / scale), h);
        } else if (f.show === "delta") {
          ctx.fillStyle = rgba(delta >= 0 ? up : down, 0.75);
          const w = (width / 2) * (maxDelta ? Math.abs(delta) / maxDelta : 0);
          ctx.fillRect(delta >= 0 ? mid : mid - w, top, w, h);
        } else {
          const wb = width * (maxTotal ? r.buy / maxTotal : 0);
          const wsell = width * (maxTotal ? r.sell / maxTotal : 0);
          ctx.fillStyle = rgba(down, 0.7);
          ctx.fillRect(left, top, wsell, h);
          ctx.fillStyle = rgba(up, 0.7);
          ctx.fillRect(left + wsell, top, wb, h);
        }
      }
    }
  }

  private drawImbalances(ctx: Ctx, rows: Row[], factor: number, bin: number, left: number, width: number, up: string, down: string, stacks: boolean) {
    const flags = imbalances(rows, this.settings.footprint.imbalance, this.settings.footprint.minVolume);
    const edge = (i: number) => [this.y((rows[i].idx + 1) * factor * bin), this.y(rows[i].idx * factor * bin)] as const;
    flags.forEach((f, i) => {
      const [top, bot] = edge(i);
      if (top === null || bot === null) return;
      // A bright edge on the imbalanced side of the cell.
      if (f.buy) {
        ctx.fillStyle = up;
        ctx.fillRect(left + width - 2, top, 2, Math.max(1, bot - top));
      }
      if (f.sell) {
        ctx.fillStyle = down;
        ctx.fillRect(left, top, 2, Math.max(1, bot - top));
      }
    });
    // Stacked imbalances (three or more rows in a row): a bar just outside the
    // cells, when there is room for it between bars.
    if (!stacks) return;
    for (const side of ["buy", "sell"] as const) {
      for (const [a, b] of stacked(flags, side)) {
        const top = this.y((rows[b].idx + 1) * factor * bin);
        const bot = this.y(rows[a].idx * factor * bin);
        if (top === null || bot === null) continue;
        ctx.fillStyle = side === "buy" ? up : down;
        ctx.fillRect(side === "buy" ? left + width + 1 : left - 3, top, 2, bot - top);
      }
    }
  }

  private drawProfile(ctx: Ctx, [from, to]: [number, number], paneWidth: number, paneHeight: number) {
    const series = this.series!;
    const top = series.coordinateToPrice(0);
    const bottom = series.coordinateToPrice(paneHeight);
    if (top === null || bottom === null) return;
    // Rows about PROFILE_ROW px tall on a round price step, never finer than a footprint level.
    const bin = this.store.bin;
    const step = Math.max(niceStep((Math.abs(top - bottom) * PROFILE_ROW) / Math.max(1, paneHeight)), bin > 0 ? bin : 0);
    const iv = this.interval;
    this.intrabar.want(this.symbol, iv, this.bars[from].time, this.bars[to].time + iv - 1);
    const bars: ProfileBar[] = [];
    for (let i = from; i <= to; i++) {
      const b = this.bars[i];
      const levels = this.store.get(b.time)?.levels;
      const parts = levels?.size ? undefined : (this.intrabar.inside(this.symbol, b.time, b.time + iv) ?? undefined);
      bars.push({ high: b.high, low: b.low, vbuy: b.vbuy, vsell: b.vsell, levels, parts });
    }
    const sums = buildProfile(bars, step, bin);
    if (!sums.size) return;
    const keys = [...sums.keys()].sort((a, b) => a - b);
    const lo = keys[0];
    const totals = Array.from({ length: keys[keys.length - 1] - lo + 1 }, (_, i) => {
      const c = sums.get(lo + i);
      return c ? c[0] + c[1] : 0;
    });
    const va = valueArea(totals);
    const max = Math.max(...totals);
    if (!(max > 0)) return;
    const right = paneWidth - 2;
    const full = paneWidth * 0.2;
    const { up, down, poc } = this.colors;
    totals.forEach((total, i) => {
      if (!total) return;
      const r = lo + i;
      const yTop = this.y((r + 1) * step);
      const yBot = this.y(r * step);
      if (yTop === null || yBot === null) return;
      const [buy, sell] = sums.get(r)!;
      const inside = va !== null && i >= va[0] && i <= va[1];
      const a = inside ? 0.45 : 0.2;
      const h = Math.max(1, yBot - yTop - (yBot - yTop > 3 ? 1 : 0));
      const wSell = (full * sell) / max;
      const wBuy = (full * buy) / max;
      ctx.fillStyle = rgba(down, a);
      ctx.fillRect(right - wSell - wBuy, yTop, wSell, h);
      ctx.fillStyle = rgba(up, a);
      ctx.fillRect(right - wBuy, yTop, wBuy, h);
      if (total === max) {
        ctx.fillStyle = poc;
        ctx.fillRect(right - full, yTop + h / 2 - 0.5, full, 1);
      }
    });
  }

  private drawAvwap(ctx: Ctx) {
    const ts = this.chart!.timeScale();
    const { up, down } = this.colors;
    const bands = this.settings.vwap.bands;
    const style: Record<Period, { width: number; dash: number[] }> = {
      D: { width: 1.5, dash: [] },
      W: { width: 2, dash: [6, 4] },
      M: { width: 2.5, dash: [2, 3] },
    };
    ctx.font = "10px ui-monospace, monospace";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const line of this.avwap) {
      const color = line.side === "high" ? down : up;
      const alpha = line.kind === "current" ? 1 : line.kind === "previous" ? 0.6 : 0.3;
      const trace = (k: number) => {
        ctx.beginPath();
        let started = false;
        let lastX = 0, lastY = 0;
        for (const p of line.points) {
          const x = ts.timeToCoordinate(p.time as UTCTimestamp);
          const y = this.y(p.vwap + k * p.sd);
          if (x === null || y === null) continue;
          if (started) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          started = true;
          lastX = x;
          lastY = y;
        }
        ctx.stroke();
        return started ? ([lastX, lastY] as const) : null;
      };
      ctx.strokeStyle = rgba(color, alpha);
      ctx.lineWidth = style[line.period].width;
      ctx.setLineDash(style[line.period].dash);
      const end = trace(0);
      ctx.lineWidth = 1;
      ctx.strokeStyle = rgba(color, alpha * 0.5);
      for (let k = 1; k <= bands; k++) {
        trace(k);
        trace(-k);
      }
      ctx.setLineDash([]);
      if (end && line.kind !== "superseded") {
        ctx.fillStyle = rgba(color, alpha);
        ctx.fillText(`${line.period}${line.side === "high" ? "▼" : "▲"}${line.kind === "previous" ? "′" : ""}`, end[0] + 4, end[1]);
      }
    }
  }
}
