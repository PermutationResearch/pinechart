// Per-bar order flow for the pane under price: delta (taker buy minus taker
// sell volume), cumulative volume delta, and trade count. All three come
// straight from the bar's exact totals; CVD restarts at each UTC day or week
// (or never), and a live update recomputes only the last point.

import { periodStart } from "./avwap";

export type CvdReset = "day" | "week" | "none";

export interface FlowBar {
  time: number;
  vbuy: number;
  vsell: number;
  count: number;
}

export interface FlowPoint {
  time: number;
  delta: number;
  cvd: number;
  count: number;
}

/** The point for `bar`, continuing from the point of the bar before it. */
export function flowPoint(prev: FlowPoint | undefined, bar: FlowBar, reset: CvdReset): FlowPoint {
  const delta = bar.vbuy - bar.vsell;
  const carry =
    prev !== undefined && (reset === "none" || periodStart(prev.time, reset === "day" ? "D" : "W") === periodStart(bar.time, reset === "day" ? "D" : "W"));
  return { time: bar.time, delta, cvd: (carry ? prev.cvd : 0) + delta, count: bar.count };
}

export function flowSeries(bars: FlowBar[], reset: CvdReset): FlowPoint[] {
  const out: FlowPoint[] = [];
  for (const b of bars) out.push(flowPoint(out[out.length - 1], b, reset));
  return out;
}

/**
 * Bring `points` up to date after the last bar changed or a new one opened,
 * touching only the end. Returns the point to send to the chart.
 */
export function updateFlow(points: FlowPoint[], bar: FlowBar, reset: CvdReset): FlowPoint {
  const last = points[points.length - 1];
  if (last && last.time === bar.time) points.pop();
  const p = flowPoint(points[points.length - 1], bar, reset);
  points.push(p);
  return p;
}
