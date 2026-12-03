import { describe, expect, it } from "vitest";
import { DEFAULT_ORDERFLOW, flowPanes, migrateOrderFlow, summary, vwapPeriods } from "../src/orderflow/settings";

describe("order-flow settings", () => {
  it("migrates the old flat settings without losing a choice", () => {
    // Shaped like a real saved state from before the per-tool panel.
    const old = {
      footprint: "cluster",
      mode: "delta",
      imbalance: 5,
      minVolume: 0,
      poc: false,
      profile: true,
      avwap: { D: true, W: true, M: false, bands: 1, trail: true },
      flow: { delta: true, cvd: true, count: true, reset: "day" },
    };
    expect(migrateOrderFlow(old)).toEqual({
      footprint: { on: true, style: "numbers", show: "delta", candles: "beside", poc: false, imbalance: 5, minVolume: 0 },
      profile: { on: true },
      vwap: { on: true, D: true, W: true, M: false, bands: 1, trail: true },
      flow: { on: true, delta: true, cvd: true, count: true, reset: "day" },
    });
  });

  it("maps old off and profile values, and turns a tool off when nothing in it was on", () => {
    const m = migrateOrderFlow({ footprint: "profile", candles: "replace", avwap: { D: false, W: false, M: false }, flow: { delta: false, cvd: false, count: false } });
    expect([m.footprint.on, m.footprint.style, m.footprint.candles, m.vwap.on, m.flow.on]).toEqual([true, "bars", "replace", false, false]);
    expect(migrateOrderFlow({ footprint: "off" }).footprint.on).toBe(false);
  });

  it("keeps a valid new-shape value and replaces bad or missing ones with defaults", () => {
    const s = structuredClone(DEFAULT_ORDERFLOW);
    s.footprint.on = false;
    s.vwap.M = true;
    expect(migrateOrderFlow(s)).toEqual(s);
    const bad = migrateOrderFlow({ footprint: { show: "nonsense", imbalance: -3 }, vwap: { bands: 9 }, flow: { reset: "hourly" } });
    expect([bad.footprint.show, bad.footprint.imbalance, bad.vwap.bands, bad.flow.reset]).toEqual(["bidask", DEFAULT_ORDERFLOW.footprint.imbalance, 3, "day"]);
    expect(migrateOrderFlow(undefined)).toEqual(DEFAULT_ORDERFLOW);
    expect(migrateOrderFlow("garbage")).toEqual(DEFAULT_ORDERFLOW);
  });

  it("draws only periods longer than a bar, and nothing when the tool is off", () => {
    const s = structuredClone(DEFAULT_ORDERFLOW);
    s.vwap = { ...s.vwap, D: true, W: true, M: true };
    expect(vwapPeriods(s, 3600)).toEqual(["D", "W", "M"]);
    expect(vwapPeriods(s, 86_400)).toEqual(["W", "M"]);
    s.vwap.on = false;
    expect(vwapPeriods(s, 3600)).toEqual([]);
  });

  it("keeps the delta pane's choices while it is switched off", () => {
    const s = structuredClone(DEFAULT_ORDERFLOW);
    s.flow.on = false;
    expect(flowPanes(s)).toEqual({ delta: false, cvd: false, count: false, reset: "day" });
    s.flow.on = true;
    expect(flowPanes(s).delta && flowPanes(s).cvd).toBe(true);
  });

  it("summarises each tool in one line, saying when a choice can't apply", () => {
    const s = structuredClone(DEFAULT_ORDERFLOW);
    expect(summary("footprint", s, 60)).toBe("Bid × Ask · numbers · candle beside · imbalance 3×");
    s.vwap = { ...s.vwap, W: true, bands: 2 };
    expect(summary("vwap", s, 86_400)).toBe("Day (n/a here), Week · ±2σ");
    expect(summary("flow", s, 60)).toBe("Delta + CVD · CVD resets daily");
    s.profile.on = false;
    expect(summary("profile", s, 60)).toBe("off");
  });
});
