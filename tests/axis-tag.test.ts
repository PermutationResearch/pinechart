import { describe, expect, it } from "vitest";
import { axisTag } from "../src/chart";

describe("price-scale tags", () => {
  it("shows a plot's name and value by default", () => {
    expect(axisTag({ title: "Momentum t-stat", color: "#e04848" })).toEqual({ title: "Momentum t-stat", lastValueVisible: true });
  });

  it("keeps the value but drops the name when names are hidden", () => {
    expect(axisTag({ title: "Momentum t-stat", color: "#e04848" }, true)).toEqual({ title: "", lastValueVisible: true });
  });

  it("gives transparent and untitled plots no tag at all", () => {
    expect(axisTag({ title: "Upper", color: "rgba(0, 0, 0, 0)" })).toEqual({ title: "", lastValueVisible: false });
    expect(axisTag({ title: "", color: "#fff" }, true).lastValueVisible).toBe(false);
  });
});
