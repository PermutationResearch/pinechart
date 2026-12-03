// Runtime-neutral description of what an indicator draws. The Pine runtime
// adapter produces this; the chart renderer consumes it.

export type PlotStyle = "line" | "stepline" | "histogram" | "columns" | "area" | "circles" | "cross";

export interface PlotPoint {
  time: number;
  /** NaN leaves a gap (Pine `na`). */
  value: number;
  /** Per-bar color override, e.g. `plot(x, color = x > 0 ? color.green : color.red)`. */
  color?: string;
}

export interface Plot {
  title: string;
  style: PlotStyle;
  color: string;
  lineWidth: number;
  points: PlotPoint[];
}

export interface HLine {
  title: string;
  price: number;
  color: string;
}

export type MarkerPosition = "aboveBar" | "belowBar" | "inBar";
export type MarkerShape = "circle" | "square" | "arrowUp" | "arrowDown";

export interface Marker {
  time: number;
  position: MarkerPosition;
  shape: MarkerShape;
  color: string;
  text?: string;
}

export interface OhlcPlot {
  title: string;
  color: string;
  points: { time: number; open: number; high: number; low: number; close: number; color?: string }[];
}

/** `fill()` between two plots or hlines; per-bar colors allowed. NaN breaks the band. */
export interface Fill {
  title: string;
  points: { time: number; a: number; b: number; color: string }[];
}

export interface TableCell {
  text: string;
  textColor: string;
  bgcolor: string;
  halign: "left" | "center" | "right";
  /** Pine size: tiny, small, normal, large, huge, auto. */
  size: string;
}

/** `table.new()` + `table.cell()`: a grid pinned to a corner of the indicator's pane. */
export interface PineTable {
  /** e.g. top_right, middle_center, bottom_left. */
  position: string;
  bgcolor: string;
  borderColor: string;
  borderWidth: number;
  frameColor: string;
  frameWidth: number;
  /** [row][column]; null for an empty or merged-away cell. */
  cells: (TableCell | null)[][];
}

export interface IndicatorResult {
  title: string;
  /** true draws on the price pane, false in its own pane below. */
  overlay: boolean;
  plots: Plot[];
  hlines: HLine[];
  markers: Marker[];
  /** Background highlights per bar (`bgcolor`). */
  backgrounds: { time: number; color: string }[];
  /** `plotcandle` / `plotbar`. */
  ohlc: OhlcPlot[];
  fills: Fill[];
  /** `barcolor()`: recolors the price candles. */
  barColors: { time: number; color: string }[];
  /** Tables as of the last bar. */
  tables: PineTable[];
  /** Script features that ran but are not drawn yet, or inputs with no data. */
  warnings: string[];
  /** Informational: inputs that are empty by nature or reconstructed. */
  notes: string[];
  /** Display option set by the app, not the script: price-scale tags show values without plot names. */
  hideNames?: boolean;
}
