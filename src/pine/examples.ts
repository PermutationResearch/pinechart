export const EXAMPLES: { name: string; code: string }[] = [
  {
    name: "EMA cross",
    code: `//@version=6
indicator("EMA Cross", overlay=true)
fastLen = input.int(9, "Fast", minval=1)
slowLen = input.int(21, "Slow", minval=1)
fast = ta.ema(close, fastLen)
slow = ta.ema(close, slowLen)
plot(fast, "Fast", color.new(#2962FF, 0), 2)
plot(slow, "Slow", color.new(#FF9800, 0), 2)
plotshape(ta.crossover(fast, slow), "Bull", shape.triangleup, location.belowbar, color.lime, text="B")
plotshape(ta.crossunder(fast, slow), "Bear", shape.triangledown, location.abovebar, color.red, text="S")
`,
  },
  {
    name: "RSI",
    code: `//@version=6
indicator("RSI", overlay=false)
len = input.int(14, "Length", minval=1)
src = input.source(close, "Source")
r = ta.rsi(src, len)
plot(r, "RSI", color.new(#7E57C2, 0), 2)
hline(70, "Overbought", color.gray)
hline(30, "Oversold", color.gray)
bgcolor(r > 70 ? color.new(color.red, 85) : r < 30 ? color.new(color.green, 85) : na)
`,
  },
  {
    name: "MACD",
    code: `//@version=6
indicator("MACD", overlay=false)
fastLen = input.int(12, "Fast")
slowLen = input.int(26, "Slow")
sigLen = input.int(9, "Signal")
[m, s, h] = ta.macd(close, fastLen, slowLen, sigLen)
plot(h, "Histogram", h >= 0 ? color.new(#26A69A, 30) : color.new(#EF5350, 30), style=plot.style_histogram)
plot(m, "MACD", #2962FF)
plot(s, "Signal", #FF6D00)
`,
  },
  {
    name: "Bollinger Bands",
    code: `//@version=6
indicator("BB", overlay=true)
len = input.int(20, "Length")
mult = input.float(2.0, "StdDev", step=0.1)
[mid, upper, lower] = ta.bb(close, len, mult)
plot(mid, "Basis", color.new(#FF6D00, 0))
plot(upper, "Upper", color.new(#2962FF, 0))
plot(lower, "Lower", color.new(#2962FF, 0))
`,
  },
  {
    name: "Volume Z-score",
    code: `//@version=6
indicator("Volume Z-score", overlay=false)
len = input.int(50, "Lookback")
z = (volume - ta.sma(volume, len)) / ta.stdev(volume, len)
plot(z, "Z", z > 2 ? color.orange : color.gray, style=plot.style_columns)
hline(2, "Spike", color.orange)
`,
  },
];
