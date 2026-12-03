import { describe, expect, it } from "vitest";
import { PineTS } from "pinets";
import { cssColor, toResult, type PineContextLike } from "../src/pine/adapter";

// Deterministic bars: a slow sine so crossovers and RSI extremes occur.
const bars = Array.from({ length: 300 }, (_, i) => {
  const close = 100 + 10 * Math.sin(i / 12) + (i % 7) * 0.1;
  return { openTime: i * 60_000, closeTime: i * 60_000 + 59_999, open: close - 0.5, high: close + 1, low: close - 1, close, volume: 10 + (i % 5) };
});

async function run(code: string) {
  return toResult((await new PineTS(bars.slice()).run(code)) as unknown as PineContextLike);
}

describe("toResult on real PineTS output", () => {
  it("maps an overlay indicator's plots, colors and shapes", async () => {
    const r = await run(`//@version=6
indicator("X", overlay=true)
f = ta.ema(close, 5)
s = ta.ema(close, 20)
plot(f, "Fast", color.new(color.blue, 0), 2)
plot(s, "Slow", style=plot.style_stepline)
plotshape(ta.crossover(f, s), "Up", shape.triangleup, location.belowbar, color.lime, text="B")
`);
    expect(r.overlay).toBe(true);
    expect(r.plots.map((p) => [p.title, p.style, p.lineWidth])).toEqual([
      ["Fast", "line", 2],
      ["Slow", "stepline", 1],
    ]);
    expect(r.plots[0].points).toHaveLength(bars.length);
    expect(r.plots[0].points[10].time).toBe(600);
    expect(r.markers.length).toBeGreaterThan(0);
    expect(r.markers[0]).toMatchObject({ position: "belowBar", shape: "arrowUp", text: "B" });
    expect(r.warnings).toEqual([]);
  });

  it("maps a pane indicator's hlines, background and leading na gap", async () => {
    const r = await run(`//@version=6
indicator("R")
v = ta.rsi(close, 14)
plot(v, "RSI")
hline(70, "Upper")
hline(30)
bgcolor(v > 60 ? color.new(color.red, 80) : na)
`);
    expect(r.overlay).toBe(false);
    expect(r.hlines.map((h) => [h.title, h.price])).toEqual([
      ["Upper", 70],
      ["", 30],
    ]);
    expect(Number.isNaN(r.plots[0].points[0].value)).toBe(true);
    expect(r.backgrounds.length).toBeGreaterThan(0);
    expect(r.backgrounds[0].color).toMatch(/^rgba\(/);
  });

  it("maps plotcandle", async () => {
    const r = await run(`//@version=6
indicator("C")
plotcandle(open, high, low, close, "Mirror")
`);
    expect(r.ohlc[0].points[5]).toMatchObject({ time: 300, open: bars[5].open, close: bars[5].close });
  });

  it("maps fill() between plots and between hlines", async () => {
    const r = await run(`//@version=5
indicator("F", overlay=true)
up = plot(close + 1, "Up")
dn = plot(close - 1, "Dn")
fill(up, dn, color=color.new(color.gray, 90), title="Band")
fill(hline(1), hline(2), color.new(color.blue, 90))
`);
    expect(r.fills.map((f) => f.title)).toEqual(["Band", "Fill"]);
    expect(r.fills[0].points[7]).toMatchObject({ time: 420, a: bars[7].close + 1, b: bars[7].close - 1 });
    expect(r.fills[0].points[7].color).toMatch(/^rgba\(/);
    expect(r.fills[1].points[0]).toMatchObject({ a: 1, b: 2 });
    expect(r.warnings).toEqual([]);
  });

  it("maps barcolor() and hides plot segments whose color is na", async () => {
    const r = await run(`//@version=5
indicator("B", overlay=true)
barcolor(close > open ? color.rgb(10, 20, 30) : na)
plot(close, "L", color = bar_index % 2 == 0 ? color.red : na)
`);
    expect(r.barColors.length).toBe(bars.length);
    expect(r.barColors[0].color).toBe("rgb(10, 20, 30)");
    expect(Number.isNaN(r.plots[0].points[1].value)).toBe(true);
    expect(r.plots[0].points[2].value).toBe(bars[2].close);
  });

  it("merges several bgcolor() and barcolor() calls into one time-ordered series", async () => {
    const r = await run(`//@version=5
indicator("M")
plot(close)
bgcolor(close > 100 ? color.red : na)
bgcolor(close <= 100 ? color.green : na)
barcolor(color.blue)
barcolor(bar_index % 2 == 0 ? color.red : na)
plotshape(close > 105, "a", shape.circle)
plotshape(close < 95, "b", shape.circle)
`);
    const ascending = (xs: { time: number }[]) => xs.every((x, i) => i === 0 || x.time > xs[i - 1].time);
    expect(ascending(r.backgrounds), "backgrounds ascending").toBe(true);
    expect(r.backgrounds.length).toBe(bars.length);
    expect(ascending(r.barColors), "barColors ascending").toBe(true);
    expect(r.barColors[0].color).not.toBe(r.barColors[1].color);
    expect(r.markers.every((m, i) => i === 0 || m.time >= r.markers[i - 1].time), "markers sorted").toBe(true);
  });

  it("maps table.new()/table.cell() as of the last bar", async () => {
    const r = await run(`//@version=6
indicator("T", overlay=true)
var t = table.new(position.bottom_left, 2, 2, bgcolor=color.new(color.black, 20), border_color=color.gray, border_width=1)
if barstate.islast
    table.cell(t, 0, 0, "Close", text_color=color.white, text_size=size.small)
    table.cell(t, 1, 0, str.tostring(close, "#.##"), text_color=color.green, bgcolor=color.navy, text_halign=text.align_right)
plot(close)
`);
    expect(r.tables).toHaveLength(1);
    const t = r.tables[0];
    expect(t).toMatchObject({ position: "bottom_left", borderWidth: 1 });
    expect(t.cells[0][0]).toMatchObject({ text: "Close", size: "small" });
    expect(t.cells[0][1]).toMatchObject({ text: bars.at(-1)!.close.toFixed(2).replace(/\.?0+$/, ""), halign: "right" });
    expect(t.cells[0][1]!.bgcolor).not.toBe("");
    expect(r.warnings).toEqual([]);
  });

  it("does not draw plots with display=display.none or display.data_window", async () => {
    const r = await run(`//@version=6
indicator("D", overlay=true)
plot(close, "Shown")
plot(close * 2, "Hidden", display=display.none)
plot(close * 3, "Data", display=display.data_window)
`);
    expect(r.plots.map((p) => p.title)).toEqual(["Shown"]);
  });

  it("drops a table that was created but never filled", async () => {
    const r = await run(`//@version=6
indicator("E", overlay=true)
show = input.bool(false, "Show")
var t = table.new(position.top_right, 2, 2, bgcolor=color.black)
if barstate.islast and show
    table.cell(t, 0, 0, "x")
plot(close)
`);
    expect(r.tables).toEqual([]);
  });

  it("turns plotarrow signs into up and down arrows", async () => {
    const r = await run(`//@version=6
indicator("A")
plotarrow(ta.change(close))
`);
    const shapes = new Set(r.markers.map((m) => m.shape));
    expect(shapes).toEqual(new Set(["arrowUp", "arrowDown"]));
  });
});

describe("cssColor", () => {
  it("converts #RRGGBBAA to rgba and passes other colors through", () => {
    expect(cssColor("#2962FF1A")).toBe("rgba(41, 98, 255, 0.102)");
    expect(cssColor("#2962FF")).toBe("#2962FF");
    expect(cssColor(null, "#000")).toBe("#000");
  });
});
