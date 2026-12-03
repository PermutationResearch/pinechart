import { describe, expect, it } from "vitest";
import { splitIndicators } from "../src/chartlists";

describe("per-chart indicator lists from an old shared list", () => {
  it("keeps the originals on the active chart and gives every other chart its own copies", () => {
    let n = 0;
    const shared = [{ key: "a", code: "x", inputs: { len: 14 } }];
    const lists = splitIndicators(shared, 3, 1, () => `k${++n}`);
    expect(lists.length).toBe(3);
    expect(lists[1]).toBe(shared);
    expect(lists[0][0]).toEqual({ key: "k1", code: "x", inputs: { len: 14 } });
    expect(lists[2][0].key).toBe("k2");
    // Editing one chart's copy leaves the others alone.
    lists[0][0].inputs.len = 50;
    expect([shared[0].inputs.len, lists[2][0].inputs.len]).toEqual([14, 14]);
  });

  it("always has at least one chart", () => {
    expect(splitIndicators([], 0, 0, () => "k").length).toBe(1);
  });
});
