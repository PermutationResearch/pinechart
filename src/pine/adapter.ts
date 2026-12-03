// PineTS run result -> IndicatorResult. Pure, so it is tested without a chart.

import type { Fill, HLine, IndicatorResult, Marker, MarkerPosition, MarkerShape, OhlcPlot, PineTable, Plot, PlotStyle, TableCell } from "../indicator";

type Opts = Record<string, unknown>;
interface PinePoint {
  time: number;
  value: unknown;
  options?: Opts;
}
interface PinePlot {
  title?: string;
  data?: PinePoint[];
  options?: Opts;
}
export interface PineContextLike {
  plots: Record<string, PinePlot>;
  indicator?: { title?: string; shorttitle?: string; overlay?: boolean };
}

const LINE_STYLES: Record<string, PlotStyle> = {
  style_line: "line",
  style_linebr: "line",
  style_stepline: "stepline",
  style_stepline_diamond: "stepline",
  style_histogram: "histogram",
  style_columns: "columns",
  style_area: "area",
  style_areabr: "area",
  style_circles: "circles",
  style_cross: "cross",
};

const DEFAULT_COLOR = "#2962FF";

/** Pine colors arrive as #RRGGBB or #RRGGBBAA; the chart wants rgba() for alpha. */
export function cssColor(c: unknown, fallback = DEFAULT_COLOR): string {
  if (typeof c !== "string" || !c) return fallback;
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})$/i.exec(c);
  if (!m) return c;
  const n = parseInt(m[1], 16);
  const a = parseInt(m[2], 16) / 255;
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${+a.toFixed(3)})`;
}

function position(loc: unknown): MarkerPosition {
  const l = String(loc ?? "abovebar").toLowerCase();
  if (l === "belowbar" || l === "bottom") return "belowBar";
  if (l === "absolute") return "inBar";
  return "aboveBar";
}

function shape(s: unknown): MarkerShape {
  const v = String(s ?? "").toLowerCase();
  if (v.includes("up")) return "arrowUp";
  if (v.includes("down")) return "arrowDown";
  if (v.includes("square") || v.includes("diamond")) return "square";
  return "circle";
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The chart requires strictly increasing times. Keeps the last point per time
 * and reports how many were dropped, so a runtime quirk shows up instead of
 * failing the whole indicator.
 */
export function inTimeOrder(data: PinePoint[], onDropped: (n: number) => void): PinePoint[] {
  let sorted = true;
  for (let i = 1; i < data.length && sorted; i++) sorted = data[i].time > data[i - 1].time;
  if (sorted) return data;
  const byTime = new Map<number, PinePoint>();
  for (const pt of data) byTime.set(pt.time, pt);
  const out = [...byTime.values()].sort((x, y) => x.time - y.time);
  onDropped(data.length - out.length || data.length);
  return out;
}

export function toResult(ctx: PineContextLike): IndicatorResult {
  const meta = ctx.indicator ?? {};
  const out: IndicatorResult = {
    title: meta.shorttitle || meta.title || "Indicator",
    overlay: Boolean(meta.overlay),
    plots: [],
    hlines: [],
    markers: [],
    backgrounds: [],
    ohlc: [],
    fills: [],
    barColors: [],
    tables: [],
    warnings: [],
    notes: [],
  };
  const warn = (w: string) => out.warnings.includes(w) || out.warnings.push(w);

  for (const [key, p] of Object.entries(ctx.plots ?? {})) {
    const data = inTimeOrder(p.data ?? [], (n) => warn(`"${p.title ?? key}": ${n} points out of time order were dropped`));
    const opts = p.options ?? {};
    const style = typeof opts.style === "string" ? opts.style : undefined;
    // display=display.none / data_window: computed for alerts, the data window or a backtest; not drawn.
    if (opts.display === "none" || opts.display === "data_window") continue;
    const title = key.startsWith("#") ? "" : (p.title ?? key);
    const time = (pt: PinePoint) => Math.floor(pt.time / 1000);

    if (key === "__tables__") {
      const last = data[data.length - 1]?.value;
      // A table created but never filled (e.g. its cells are behind a "show" input) draws nothing.
      if (Array.isArray(last)) out.tables = last.flatMap((t) => (t && !t._deleted ? [toTable(t)] : [])).filter((t) => t.cells.some((row) => row.some((c) => c && c.text)));
      continue;
    }
    if (key.startsWith("__")) {
      if (data.some((pt) => Array.isArray(pt.value) && pt.value.length)) warn(`${key.replaceAll("_", "")} drawings are not drawn yet`);
      continue;
    }

    switch (style) {
      case "hline": {
        const price = data.find((pt) => isNum(pt.value))?.value;
        if (isNum(price)) out.hlines.push({ title, price, color: cssColor(opts.color, "#787B86") } satisfies HLine);
        break;
      }
      case "shape":
      case "char":
      case "arrow": {
        for (const pt of data) {
          const v = pt.value;
          if (v == null || v === false || v === 0 || (typeof v === "number" && Number.isNaN(v))) continue;
          const o = { ...opts, ...pt.options };
          const down = typeof v === "number" && v < 0;
          out.markers.push({
            time: time(pt),
            position: o.location ? position(o.location) : down ? "aboveBar" : "belowBar",
            shape: o.shape ? shape(o.shape) : down ? "arrowDown" : style === "char" ? "circle" : "arrowUp",
            color: cssColor(o.color, down ? "#F23645" : "#089981"),
            text: (o.text as string | undefined) ?? (style === "char" ? (o.char as string | undefined) : undefined),
          } satisfies Marker);
        }
        break;
      }
      case "background":
        for (const pt of data) {
          const c = pt.options?.color ?? opts.color;
          if (c) out.backgrounds.push({ time: time(pt), color: cssColor(c) });
        }
        break;
      case "candle":
      case "bar": {
        const plot: OhlcPlot = { title, color: cssColor(opts.color, "#787B86"), points: [] };
        for (const pt of data) {
          const v = pt.value;
          if (!Array.isArray(v) || !v.every(isNum)) continue;
          const c = pt.options?.color;
          plot.points.push({ time: time(pt), open: v[0], high: v[1], low: v[2], close: v[3], ...(c ? { color: cssColor(c) } : {}) });
        }
        out.ohlc.push(plot);
        break;
      }
      case "fill": {
        const a = ctx.plots[String(opts.plot1)]?.data;
        const b = ctx.plots[String(opts.plot2)]?.data;
        if (!a || !b) {
          warn(`fill() references a plot that was not found`);
          break;
        }
        const fill: Fill = { title, points: [] };
        data.forEach((pt, i) => {
          const va = a[i]?.value;
          const vb = b[i]?.value;
          const c = pt.options && "color" in pt.options ? pt.options.color : opts.color;
          // Index-aligned; NaN or an empty color breaks the band, as na does in Pine.
          const ok = isNum(va) && isNum(vb) && Boolean(c);
          fill.points.push({ time: time(pt), a: ok ? (va as number) : NaN, b: ok ? (vb as number) : NaN, color: ok ? cssColor(c) : "" });
        });
        out.fills.push(fill);
        break;
      }
      case "barcolor":
        for (const pt of data) {
          const c = pt.options?.color;
          if (c) out.barColors.push({ time: time(pt), color: cssColor(c) });
        }
        break;
      default: {
        const plotStyle = style === undefined ? "line" : LINE_STYLES[style];
        if (!plotStyle) {
          warn(`plot style "${style}" is not drawn yet`);
          break;
        }
        const base = cssColor(opts.color);
        const plot: Plot = { title, style: plotStyle, color: base, lineWidth: isNum(opts.linewidth) ? opts.linewidth : 1, points: [] };
        for (const pt of data) {
          const c = pt.options?.color;
          // color = na hides that bar's segment.
          const hidden = pt.options !== undefined && "color" in pt.options && c == null;
          const color = c == null ? undefined : cssColor(c);
          plot.points.push({ time: time(pt), value: isNum(pt.value) && !hidden ? pt.value : NaN, ...(color && color !== base ? { color } : {}) });
        }
        out.plots.push(plot);
      }
    }
  }
  // Several bgcolor()/barcolor()/plotshape() calls arrive as separate runs;
  // the chart wants one time-ordered series, and later calls draw on top.
  out.backgrounds = lastPerTime(out.backgrounds);
  out.barColors = lastPerTime(out.barColors);
  out.markers.sort((x, y) => x.time - y.time);
  return out;
}

function lastPerTime<T extends { time: number }>(items: T[]): T[] {
  const byTime = new Map<number, T>();
  for (const it of items) byTime.set(it.time, it);
  return [...byTime.values()].sort((x, y) => x.time - y.time);
}

interface RawCell {
  text?: unknown;
  text_color?: unknown;
  bgcolor?: unknown;
  text_halign?: unknown;
  text_size?: unknown;
  _merged?: boolean;
  _merge_parent?: unknown;
}

function toTable(t: Record<string, unknown>): PineTable {
  const rows = Array.isArray(t.cells) ? (t.cells as (RawCell | null)[][]) : [];
  const cell = (c: RawCell | null): TableCell | null => {
    // A cell merged into another cell's span is drawn by that cell.
    if (!c || (c._merged && c._merge_parent != null)) return null;
    const halign = String(c.text_halign ?? "center");
    return {
      text: String(c.text ?? ""),
      textColor: cssColor(c.text_color, "#FFFFFF"),
      bgcolor: c.bgcolor ? cssColor(c.bgcolor) : "",
      halign: halign === "left" || halign === "right" ? halign : "center",
      size: String(c.text_size ?? "normal"),
    };
  };
  return {
    position: String(t.position ?? "top_right"),
    bgcolor: t.bgcolor ? cssColor(t.bgcolor) : "",
    borderColor: t.border_color ? cssColor(t.border_color) : "",
    borderWidth: isNum(t.border_width) ? t.border_width : 0,
    frameColor: t.frame_color ? cssColor(t.frame_color) : "",
    frameWidth: isNum(t.frame_width) ? t.frame_width : 0,
    cells: rows.map((r) => (Array.isArray(r) ? r.map(cell) : [])),
  };
}
