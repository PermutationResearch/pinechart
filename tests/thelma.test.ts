import { afterAll, describe, expect, it, vi } from "vitest";
import { PinechartProvider } from "../src/pine/provider";
import { findRow, parseThelma, thelmaValue, type ThelmaRow } from "../src/pine/thelma";

const row = (symbol: string, over: Partial<ThelmaRow> = {}): ThelmaRow => ({
  symbol, rank: 1, verdict: "study", sizing_verdict: "Add", model_target_weight: 0.118899, recommended_delta_weight: 0.05,
  expected_return_pct: 13.67, probability_weighted_return_pct: 27.26, company_score: 70.45, sector_score: 85.34, evidence_score: 100,
  ...over,
});
const body = { model_targets: { as_of: "2026-09-28", rows: [row("MSFT"), row("GOOG", { verdict: "avoid", sizing_verdict: "No Trade", expected_return_pct: 7.7 })] } };
const DAY = 86_400_000;
const asOf = Date.parse("2026-09-28T00:00:00Z");

describe("Thelma snapshot", () => {
  it("becomes usable only at the end of its as-of day", () => {
    expect(parseThelma(body).availableAt).toBe(asOf + DAY);
  });

  it("turns verdicts into numbers and weights into percent", () => {
    const snap = parseThelma(body);
    const msft = findRow(snap, "msft")!;
    expect(thelmaValue(msft, "SIZING")).toBe(1);
    expect(thelmaValue(msft, "VERDICT")).toBe(1);
    expect(thelmaValue(msft, "TARGET_WEIGHT")).toBeCloseTo(11.89, 2);
    expect(thelmaValue(findRow(snap, "GOOG")!, "SIZING")).toBe(0);
    expect(thelmaValue(findRow(snap, "GOOG")!, "VERDICT")).toBe(-1);
    expect(thelmaValue(row("X", { sizing_verdict: "Trim" }), "SIZING")).toBe(-1);
    expect(Number.isNaN(thelmaValue(row("X", { company_score: null as unknown as number }), "COMPANY")), "missing number is na").toBe(true);
  });

  it("finds Alphabet under either share class", () => {
    expect(findRow(parseThelma(body), "GOOGL")?.symbol).toBe("GOOG");
  });
});

describe("THELMA: series from the provider", () => {
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string) => {
    if (!String(url).includes("thelmafinance.com")) throw new Error(`unexpected fetch ${url}`);
    return new Response(JSON.stringify(body), { status: 200 });
  });
  afterAll(() => vi.stubGlobal("fetch", realFetch));

  it("has no value before the snapshot existed, then holds it (no look-ahead)", async () => {
    const p = new PinechartProvider();
    const start = asOf - 3 * DAY;
    const bars = await p.getMarketData("THELMA__MSFT.EXPECTED", "D", undefined, start, asOf + 5 * DAY);
    expect(bars.some((b) => b.openTime <= asOf), "no bar on or before the as-of day").toBe(false);
    expect(bars[0].openTime).toBe(asOf + DAY);
    expect(bars.every((b) => b.close === 13.67)).toBe(true);
    expect(p.approximations()[0][1]).toMatch(/^Thelma snapshot of 2026-09-28 \(\d+ days old\)/);
  });

  it("reports a stock Thelma doesn't cover as expected, not as a failure", async () => {
    const p = new PinechartProvider();
    const bars = await p.getMarketData("THELMA__TSLA.EXPECTED", "D", undefined, asOf, asOf + 3 * DAY);
    expect(bars.every((b) => Number.isNaN(b.close))).toBe(true);
    expect(p.missingInputs()).toEqual([{ ticker: "THELMA:TSLA.EXPECTED", reason: "not one of Thelma's 2 model targets", expected: true }]);
  });
});
