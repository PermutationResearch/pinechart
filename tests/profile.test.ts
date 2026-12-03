import { describe, expect, it } from "vitest";
import { buildProfile, niceStep } from "../src/orderflow/profile";

const total = (rows: Map<number, [number, number]>) => [...rows.values()].reduce((s, [b, v]) => s + b + v, 0);

describe("volume profile of the bars on screen", () => {
  it("rounds row steps up to 1, 2, 2.5 or 5 times a power of ten", () => {
    expect([niceStep(0.37), niceStep(2), niceStep(2.2), niceStep(4), niceStep(7), niceStep(0.0031)]).toEqual([0.5, 2, 2.5, 5, 10, 0.005]);
  });

  it("spreads a bar without footprint evenly over its range, keeping every unit of volume", () => {
    // 10..14 over rows of 2: row 5 covers 10-12, row 6 12-14 -> half each.
    const rows = buildProfile([{ high: 14, low: 10, vbuy: 6, vsell: 2 }], 2, 0);
    expect([...rows]).toEqual([
      [5, [3, 1]],
      [6, [3, 1]],
    ]);
    // A range not on row edges: 9..12.5 -> rows 4 (9-10: 1/3.5), 5 (10-12: 2/3.5), 6 (12-12.5: 0.5/3.5).
    const odd = buildProfile([{ high: 12.5, low: 9, vbuy: 7, vsell: 0 }], 2, 0);
    expect([odd.get(4)![0], odd.get(5)![0], odd.get(6)![0]].map((v) => +v.toFixed(9))).toEqual([2, 4, 1]);
    expect(total(odd)).toBeCloseTo(7, 12);
  });

  it("puts a one-price bar in its row", () => {
    expect([...buildProfile([{ high: 5, low: 5, vbuy: 1, vsell: 1 }], 2, 0)]).toEqual([[2, [1, 1]]]);
  });

  it("uses exact footprint levels where a bar has them, by level midpoint", () => {
    const levels = new Map<number, [number, number]>([
      [40, [1, 0]], // 10.00-10.25, mid 10.125 -> row 5 at step 2
      [47, [0, 2]], // 11.75-12.00, mid 11.875 -> row 5
      [48, [3, 0]], // 12.00-12.25 -> row 6
    ]);
    const rows = buildProfile([{ high: 99, low: 1, vbuy: 100, vsell: 100, levels }, { high: 12, low: 12, vbuy: 1, vsell: 0 }], 2, 0.25);
    expect([...rows].sort((a, b) => a[0] - b[0])).toEqual([
      [5, [1, 2]],
      [6, [4, 0]],
    ]);
    // A level wider than a row edge goes where most of it is: 9-12 at step 2 has its midpoint (10.5) in row 5, not row 4.
    expect([...buildProfile([{ high: 12, low: 9, vbuy: 0, vsell: 0, levels: new Map([[3, [1, 0]]]) }], 2, 3)]).toEqual([[5, [1, 0]]]);
  });
});
