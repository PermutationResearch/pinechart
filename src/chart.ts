import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  LineType,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { Candle } from "./core";
import { FillPrimitive } from "./fill";
import type { IndicatorResult, OhlcPlot, PineTable, Plot } from "./indicator";
import { OrderFlowLayer } from "./orderflow/layer";
import { flowPanes, type OrderFlowSettings } from "./orderflow/settings";
import { flowSeries, updateFlow, type FlowPoint } from "./orderflow/delta";
import { renderTable } from "./tables";

const t = (s: number) => s as UTCTimestamp;

/** Everything one indicator added to the chart, so it can be removed or redrawn. */
interface Drawn {
  series: ISeriesApi<SeriesType>[];
  pane: number;
  markers?: ISeriesMarkersPluginApi<Time>;
  fills: { host: ISeriesApi<SeriesType>; prim: FillPrimitive }[];
  /** Everything except the data; equal shapes redraw by replacing data only. */
  shape: string;
  refill: ((r: IndicatorResult) => void)[];
}

const shapeOf = (r: IndicatorResult) =>
  JSON.stringify([
    r.overlay,
    r.backgrounds.length > 0,
    r.markers.length > 0,
    r.plots.map((p) => [p.style, p.title, p.color, p.lineWidth]),
    r.ohlc.map((o) => [o.title, o.color]),
    r.hlines,
    r.fills.length,
    r.hideNames ?? false,
  ]);

const markerData = (r: IndicatorResult) => r.markers.map((m) => ({ ...m, time: t(m.time) }));
const backgroundData = (r: IndicatorResult) => r.backgrounds.map((b) => ({ time: t(b.time), value: 1, color: b.color }));

/** Price-scale tag of a plot: its name (unless hidden) and last value. Transparent plots
 * (e.g. band edges kept only for fill()) and untitled ones get no tag. */
export function axisTag(p: Pick<Plot, "title" | "color">, hideNames = false) {
  const invisible = /rgba\([^)]*,\s*0(\.0+)?\)$/.test(p.color);
  return { title: invisible || hideNames ? "" : p.title, lastValueVisible: Boolean(p.title) && !invisible };
}

function plotData(p: Plot) {
  const area = p.style === "area";
  return p.points.map((pt) =>
    Number.isNaN(pt.value) ? { time: t(pt.time) } : { time: t(pt.time), value: pt.value, ...(pt.color && !area ? { color: pt.color } : {}) },
  );
}

function ohlcData(p: OhlcPlot) {
  return p.points.map((pt) => ({ ...pt, time: t(pt.time), ...(pt.color ? { color: pt.color, wickColor: pt.color } : {}) }));
}

function token(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Same hue with a new alpha; accepts #RRGGBB and rgba(). */
function withAlpha(color: string, alpha: number) {
  const hex = /^#([0-9a-f]{6})$/i.exec(color);
  if (hex) {
    const n = parseInt(hex[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  return color.replace(/rgba\(([^,]+),([^,]+),([^,]+),[^)]+\)/, `rgba($1,$2,$3, ${alpha})`);
}

export class PriceChart {
  readonly chart: IChartApi;
  private candles: ISeriesApi<"Candlestick">;
  private volume: ISeriesApi<"Histogram">;
  private drawn = new Map<string, Drawn>();
  /** Bars as last set, for re-coloring with barcolor(). */
  private bars: Candle[] = [];
  /** barcolor() per indicator, time -> color; later indicators win. */
  private barColorLayers = new Map<string, Map<number, string>>();
  private upDim = token("--up-dim");
  private downDim = token("--down-dim");
  private up = token("--up");
  private down = token("--down");
  /** Footprint, volume profile and trailing VWAPs on the price pane. */
  readonly orderflow = new OrderFlowLayer({ up: token("--up"), down: token("--down"), text: token("--text"), poc: token("--accent") });
  /** Delta / CVD pane and trade-count pane under price, and the points they show. */
  private flow: { delta?: ISeriesApi<"Histogram">; cvd?: ISeriesApi<"Line">; count?: ISeriesApi<"Histogram">; points: FlowPoint[] } = { points: [] };
  private flowKey = "";

  /** Pine tables per indicator, drawn as HTML over the indicator's pane. */
  private tables = new Map<string, PineTable[]>();
  private tableLayer: HTMLDivElement;
  private layoutQueued = false;

  constructor(private el: HTMLElement) {
    this.tableLayer = document.createElement("div");
    this.tableLayer.className = "pine-tables";
    el.append(this.tableLayer);
    new ResizeObserver(() => this.queueTableLayout()).observe(el);
    this.chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: token("--bg") },
        textColor: token("--muted"),
        fontFamily: token("--mono"),
        fontSize: 11,
        panes: { separatorColor: token("--line"), enableResize: true },
      },
      grid: { vertLines: { color: token("--grid") }, horzLines: { color: token("--grid") } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: token("--line") },
      timeScale: { borderColor: token("--line"), timeVisible: true, secondsVisible: true, rightOffset: 6 },
    });
    this.candles = this.chart.addSeries(CandlestickSeries, {
      upColor: token("--up"),
      downColor: token("--down"),
      borderVisible: false,
      wickUpColor: token("--up"),
      wickDownColor: token("--down"),
    });
    this.volume = this.chart.addSeries(HistogramSeries, {
      priceScaleId: "vol",
      priceFormat: { type: "volume" },
      priceLineVisible: false,
      lastValueVisible: false,
    });
    this.chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    this.candles.attachPrimitive(this.orderflow);
  }

  setCandles(bars: Candle[], precision: number, interval: number, symbol: string) {
    const minMove = 1 / 10 ** precision;
    this.candles.applyOptions({ priceFormat: { type: "price", precision, minMove } });
    this.bars = bars.slice();
    this.candles.setData(this.bars.map((b) => this.candleData(b)));
    this.volume.setData(bars.map((b) => this.volumeBar(b)));
    this.orderflow.setBars(this.bars, interval, symbol);
    this.fillFlow();
  }

  /** While the footprint is on, the layer draws thin candles beside its cells and
   * the candle series only keeps the price scale and last-price line. */
  setOrderFlow(settings: OrderFlowSettings) {
    const before = this.orderflow.drawsCandles;
    this.orderflow.setSettings(settings);
    const hidden = this.orderflow.drawsCandles;
    const clear = "rgba(0,0,0,0)";
    this.candles.applyOptions({
      upColor: hidden ? clear : token("--up"),
      downColor: hidden ? clear : token("--down"),
      wickUpColor: hidden ? clear : token("--up"),
      wickDownColor: hidden ? clear : token("--down"),
    });
    if (before !== hidden) this.candles.setData(this.bars.map((b) => this.candleData(b)));
    this.syncFlow();
  }

  /** Build the flow panes the settings ask for, directly under price. */
  private syncFlow() {
    const f = flowPanes(this.orderflow.settings);
    const key = JSON.stringify(f);
    if (key === this.flowKey) return;
    this.flowKey = key;
    for (const s of [this.flow.delta, this.flow.cvd, this.flow.count]) if (s) this.chart.removeSeries(s);
    this.flow = { points: [] };
    this.tidyPanes();
    let below = 1;
    if (f.delta || f.cvd) {
      const pane = this.chart.panes().length;
      if (f.delta) {
        // With CVD on the axis, delta draws on its own hidden scale in the lower part of the pane.
        this.flow.delta = this.chart.addSeries(
          HistogramSeries,
          { priceScaleId: f.cvd ? "flow-delta" : "right", priceLineVisible: false, lastValueVisible: !f.cvd, title: f.cvd ? "" : "Δ", base: 0 },
          pane,
        );
        if (f.cvd) this.flow.delta.priceScale().applyOptions({ visible: false, scaleMargins: { top: 0.5, bottom: 0 } });
      }
      if (f.cvd) this.flow.cvd = this.chart.addSeries(LineSeries, { color: token("--accent"), lineWidth: 2, priceLineVisible: false, title: "CVD" }, pane);
      this.chart.panes()[pane].moveTo(below++);
    }
    if (f.count) {
      const pane = this.chart.panes().length;
      this.flow.count = this.chart.addSeries(HistogramSeries, { color: token("--muted"), priceLineVisible: false, title: "trades", priceFormat: { type: "volume" } }, pane);
      this.chart.panes()[pane].moveTo(below);
    }
    this.tidyPanes();
    this.sizeIndicatorPanes();
    this.fillFlow();
  }

  private fillFlow() {
    const { delta, cvd, count } = this.flow;
    if (!delta && !cvd && !count) return;
    this.flow.points = flowSeries(this.bars, this.orderflow.settings.flow.reset);
    delta?.setData(this.flow.points.map((p) => this.deltaBar(p)));
    cvd?.setData(this.flow.points.map((p) => ({ time: t(p.time), value: p.cvd })));
    count?.setData(this.flow.points.map((p) => ({ time: t(p.time), value: p.count })));
  }

  private deltaBar(p: FlowPoint) {
    return { time: t(p.time), value: p.delta, color: p.delta >= 0 ? this.up : this.down };
  }

  /** After a symbol or interval change: latest bars at the default zoom, prices autoscaled. */
  resetView() {
    this.chart.timeScale().resetTimeScale();
    this.chart.panes().forEach((_, i) => {
      for (const side of ["left", "right"]) this.chart.priceScale(side, i).applyOptions({ autoScale: true });
    });
  }

  updateCandle(b: Candle) {
    const last = this.bars[this.bars.length - 1];
    if (last && last.time === b.time) this.bars[this.bars.length - 1] = b;
    else this.bars.push(b);
    this.candles.update(this.candleData(b));
    this.volume.update(this.volumeBar(b));
    this.orderflow.barChanged();
    const { delta, cvd, count } = this.flow;
    if (delta || cvd || count) {
      const p = updateFlow(this.flow.points, b, this.orderflow.settings.flow.reset);
      delta?.update(this.deltaBar(p));
      cvd?.update({ time: t(p.time), value: p.cvd });
      count?.update({ time: t(p.time), value: p.count });
    }
  }

  /** barcolor(): recolor candles; only the changed tail is pushed when possible. */
  private setBarColors(id: string, colors: IndicatorResult["barColors"]) {
    const prev = this.barColorLayers.get(id);
    if (!colors.length) {
      if (prev) {
        this.barColorLayers.delete(id);
        this.candles.setData(this.bars.map((b) => this.candleData(b)));
      }
      return;
    }
    const next = new Map(colors.map((c) => [c.time, c.color]));
    this.barColorLayers.set(id, next);
    const last = this.bars[this.bars.length - 1];
    const sameExceptLast = (x: Map<number, string>, y: Map<number, string>) =>
      [...x].every(([time, c]) => time === last.time || y.get(time) === c);
    const onlyLastChanged = prev && last && sameExceptLast(next, prev) && sameExceptLast(prev, next);
    if (onlyLastChanged) this.candles.update(this.candleData(last));
    else this.candles.setData(this.bars.map((b) => this.candleData(b)));
  }

  private candleData(b: Candle) {
    let color: string | undefined;
    if (!this.orderflow.drawsCandles) for (const layer of this.barColorLayers.values()) color = layer.get(b.time) ?? color;
    return {
      time: t(b.time), open: b.open, high: b.high, low: b.low, close: b.close,
      ...(color ? { color, wickColor: color, borderColor: color } : {}),
    };
  }

  /** Draw (or redraw) one indicator under a stable id. On failure nothing new is left on the chart. */
  draw(id: string, r: IndicatorResult) {
    const before = new Set(this.chart.panes().flatMap((p) => p.getSeries()));
    try {
      this.drawUnchecked(id, r);
    } catch (e) {
      for (const s of this.chart.panes().flatMap((p) => p.getSeries())) if (!before.has(s)) this.chart.removeSeries(s);
      this.tidyPanes();
      throw e;
    }
  }

  private drawUnchecked(id: string, r: IndicatorResult) {
    const prev = this.drawn.get(id);
    const shape = shapeOf(r);
    this.setBarColors(id, r.barColors);
    this.setTables(id, r.tables);
    if (prev && prev.shape === shape) {
      // Fast path for live recalcs: same series, new data.
      for (const fill of prev.refill) fill(r);
      prev.markers?.setMarkers(markerData(r));
      return;
    }
    // A redraw reuses its pane; new series go in before old ones come out, so
    // the pane never empties and keeps its height.
    const pane = r.overlay ? 0 : prev && prev.pane > 0 ? prev.pane : this.chart.panes().length;
    const series: ISeriesApi<SeriesType>[] = [];
    const refill: Drawn["refill"] = [];
    const add = (s: ISeriesApi<SeriesType>, fill: (r: IndicatorResult) => void) => {
      series.push(s);
      refill.push(fill);
      fill(r);
    };
    if (r.backgrounds.length) {
      const s = this.addBackground(id, pane);
      add(s, (r) => s.setData(backgroundData(r)));
    }
    r.plots.forEach((p, i) => {
      const s = this.addPlot(p, pane, r.hideNames);
      add(s, (r) => s.setData(plotData(r.plots[i])));
    });
    r.ohlc.forEach((p, i) => {
      const s = this.addOhlc(p, pane, r.hideNames);
      add(s, (r) => s.setData(ohlcData(r.ohlc[i])));
    });

    // hline() becomes a price line on the pane's first series; an indicator
    // with only hlines gets an invisible carrier series.
    if (r.hlines.length) {
      let carrier = series.find((s) => !this.isBackground(s));
      if (!carrier) {
        carrier = this.chart.addSeries(LineSeries, { visible: false }, pane);
        series.push(carrier);
      }
      for (const h of r.hlines) {
        carrier.createPriceLine({ price: h.price, color: h.color, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false, title: h.title });
      }
    }
    // fill(): a primitive on a series sharing the plots' price scale.
    const fills: Drawn["fills"] = [];
    r.fills.forEach((_, i) => {
      let host = series.find((s) => !this.isBackground(s)) ?? (r.overlay ? this.candles : undefined);
      if (!host) {
        host = this.chart.addSeries(LineSeries, { visible: false }, pane);
        series.push(host);
      }
      const prim = new FillPrimitive();
      host.attachPrimitive(prim);
      fills.push({ host, prim });
      refill.push((r) => prim.setPoints(r.fills[i].points));
      prim.setPoints(r.fills[i].points);
    });

    // Markers need a series in the pane; fall back to the price series.
    if (!r.overlay && !series.some((s) => !this.isBackground(s)) && r.markers.length) series.push(this.chart.addSeries(LineSeries, { visible: false }, pane));

    let markers: ISeriesMarkersPluginApi<Time> | undefined;
    if (r.markers.length) {
      markers = createSeriesMarkers(r.overlay ? this.candles : series.find((s) => !this.isBackground(s))!, markerData(r));
    }

    if (prev) this.detach(prev);
    const isNewPane = !r.overlay && !(prev && prev.pane === pane);
    this.drawn.set(id, { series, pane, markers, fills, shape, refill });
    this.tidyPanes();
    if (isNewPane) this.sizeIndicatorPanes();
  }

  /** Empty an indicator's plots but keep its series and pane, so the layout
   * doesn't jump while a new result is computed. */
  blank(id: string) {
    const d = this.drawn.get(id);
    if (!d) return;
    for (const s of d.series) s.setData([]);
    d.markers?.setMarkers([]);
    for (const f of d.fills) f.prim.setPoints([]);
    this.setBarColors(id, []);
    this.setTables(id, []);
  }

  remove(id: string) {
    const d = this.drawn.get(id);
    if (!d) return;
    this.detach(d);
    this.drawn.delete(id);
    this.setBarColors(id, []);
    this.setTables(id, []);
    this.tidyPanes();
  }

  private detach(d: Drawn) {
    d.markers?.detach();
    for (const f of d.fills) f.host.detachPrimitive(f.prim);
    for (const s of d.series) this.chart.removeSeries(s);
  }

  private setTables(id: string, tables: PineTable[]) {
    if (tables.length) this.tables.set(id, tables);
    else if (!this.tables.delete(id)) return;
    this.queueTableLayout();
  }

  /** Lay tables out after the chart has applied pane changes for this frame. */
  private queueTableLayout() {
    if (this.layoutQueued) return;
    this.layoutQueued = true;
    requestAnimationFrame(() => {
      this.layoutQueued = false;
      this.layoutTables();
    });
  }

  private layoutTables() {
    const panes = this.chart.panes();
    const tops: number[] = [];
    let y = 0;
    for (const p of panes) {
      tops.push(y);
      y += p.getHeight() + 1; // 1px pane separator
    }
    const width = this.el.clientWidth - this.chart.priceScale("right").width();
    const boxes: HTMLElement[] = [];
    for (const [id, tables] of this.tables) {
      const pane = this.drawn.get(id)?.pane ?? 0;
      const top = tops[pane] ?? 0;
      const height = panes[pane]?.getHeight() ?? 0;
      for (const t of tables) {
        const box = document.createElement("div");
        box.className = "pine-table-box";
        const [v, h] = t.position.split("_");
        Object.assign(box.style, {
          top: `${top}px`,
          height: `${height}px`,
          width: `${width}px`,
          alignItems: v === "top" ? "flex-start" : v === "bottom" ? "flex-end" : "center",
          justifyContent: h === "left" ? "flex-start" : h === "right" ? "flex-end" : "center",
        });
        box.append(renderTable(t));
        boxes.push(box);
      }
    }
    this.tableLayer.replaceChildren(...boxes);
    // A table taller than its pane shrinks to fit, anchored to its corner, instead of spilling into the next pane.
    for (const box of boxes) {
      const table = box.firstElementChild as HTMLElement;
      const room = box.clientHeight - 12;
      const scale = room > 0 && table.offsetHeight > room ? room / table.offsetHeight : 1;
      table.style.transform = scale < 1 ? `scale(${scale})` : "";
      table.style.transformOrigin = `${box.style.alignItems === "flex-end" ? "bottom" : box.style.alignItems === "center" ? "center" : "top"} ${
        box.style.justifyContent === "flex-start" ? "left" : box.style.justifyContent === "center" ? "center" : "right"
      }`;
    }
  }

  /** Equal indicator panes; price keeps at least half the height. */
  private sizeIndicatorPanes() {
    const [price, ...rest] = this.chart.panes();
    for (const p of rest) p.setStretchFactor(1);
    price?.setStretchFactor(Math.max(2, rest.length * 1.25));
  }

  /** Drop empty indicator panes and re-read where each indicator now lives. */
  private tidyPanes() {
    const panes = this.chart.panes();
    for (let i = panes.length - 1; i > 0; i--) if (panes[i].getSeries().length === 0) this.chart.removePane(i);
    for (const d of this.drawn.values()) d.pane = d.series[0]?.getPane().paneIndex() ?? 0;
    if (this.tables.size) this.queueTableLayout();
  }

  /** bgcolor(): a full-height histogram on a hidden scale in the indicator's pane. */
  private addBackground(id: string, pane: number): ISeriesApi<SeriesType> {
    const s = this.chart.addSeries(HistogramSeries, { priceScaleId: `bg-${id}`, priceLineVisible: false, lastValueVisible: false, base: 0 }, pane);
    s.priceScale().applyOptions({ visible: false, scaleMargins: { top: 0, bottom: 0 } });
    return s;
  }

  private isBackground(s: ISeriesApi<SeriesType>) {
    return s.options().priceScaleId?.startsWith("bg-") ?? false;
  }

  private volumeBar(b: Candle) {
    return { time: t(b.time), value: b.vbuy + b.vsell, color: b.close >= b.open ? this.upDim : this.downDim };
  }

  private addPlot(p: Plot, pane: number, hideNames?: boolean): ISeriesApi<SeriesType> {
    const common = { ...axisTag(p, hideNames), priceLineVisible: false };
    switch (p.style) {
      case "histogram":
      case "columns":
        return this.chart.addSeries(HistogramSeries, { ...common, color: p.color }, pane);
      case "area":
        return this.chart.addSeries(
          AreaSeries,
          { ...common, lineColor: p.color, topColor: withAlpha(p.color, 0.35), bottomColor: withAlpha(p.color, 0.02), lineWidth: lw(p.lineWidth) },
          pane,
        );
      default: {
        const dots = p.style === "circles" || p.style === "cross";
        return this.chart.addSeries(
          LineSeries,
          {
            ...common,
            color: p.color,
            lineWidth: lw(p.lineWidth),
            lineType: p.style === "stepline" ? LineType.WithSteps : LineType.Simple,
            lineVisible: !dots,
            pointMarkersVisible: dots,
          },
          pane,
        );
      }
    }
  }

  private addOhlc(p: OhlcPlot, pane: number, hideNames?: boolean): ISeriesApi<SeriesType> {
    return this.chart.addSeries(
      CandlestickSeries,
      { title: hideNames ? "" : p.title, upColor: p.color, downColor: p.color, wickColor: p.color, borderVisible: false, priceLineVisible: false },
      pane,
    );
  }
}

const lw = (n: number) => Math.min(4, Math.max(1, Math.round(n))) as 1 | 2 | 3 | 4;
