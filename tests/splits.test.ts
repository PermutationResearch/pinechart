import { describe, expect, it } from "vitest";
import { clampShare, gridTemplate } from "../src/splits";

describe("dividers between charts", () => {
  it("sets the grid from the divider positions", () => {
    expect(gridTemplate(2, { cols: 0.3, rows: 1 })).toEqual({ columns: "30.00fr 70.00fr", rows: "1fr" });
    expect(gridTemplate(3, { cols: 0.6, rows: 0.25 })).toEqual({ columns: "60.00fr 40.00fr", rows: "25.00fr 75.00fr" });
    expect(gridTemplate(1, { cols: 0.2, rows: 0.2 })).toEqual({ columns: "1fr", rows: "1fr" });
  });

  it("keeps every chart at least 15% of the area", () => {
    expect([clampShare(0.01), clampShare(0.99), clampShare(0.4), clampShare(Number.NaN)]).toEqual([0.15, 0.85, 0.4, 0.5]);
  });
});
