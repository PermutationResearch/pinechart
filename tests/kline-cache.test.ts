import { describe, expect, it } from "vitest";
import type { Kline } from "pinets";
import { mergeKlines, missingRanges } from "../src/pine/provider";

const M = 60_000;
const k = (min: number, close = min): Kline => ({
  openTime: min * M,
  closeTime: min * M + M - 1,
  open: close,
  high: close,
  low: close,
  close,
  volume: 1,
  quoteAssetVolume: 0,
  numberOfTrades: 0,
  takerBuyBaseAssetVolume: 0,
  takerBuyQuoteAssetVolume: 0,
  ignore: 0,
});

describe("reusing downloaded klines", () => {
  const held = [k(100), k(101), k(102)];

  it("fetches everything when nothing is held", () => {
    expect(missingRanges([], 50 * M, 200 * M, M)).toEqual([[50 * M, 200 * M]]);
  });

  it("fetches only the newest held bar onward when the request is inside what's held", () => {
    // The last held bar (102) may have been open, so it is fetched again.
    expect(missingRanges(held, 100 * M, 105 * M, M)).toEqual([[102 * M, 105 * M]]);
  });

  it("also fetches older history the store lacks, up to the first held bar", () => {
    expect(missingRanges(held, 90 * M + 30_000, 102 * M + 10, M)).toEqual([
      [90 * M + 30_000, 100 * M - 1],
      [102 * M, 102 * M + 10],
    ]);
  });

  it("merges by open time, newer fetches replacing held bars, oldest first", () => {
    const merged = mergeKlines(held, [k(102, 999), k(103)], [k(99)]);
    expect(merged.map((x) => [x.openTime / M, x.close])).toEqual([
      [99, 99],
      [100, 100],
      [101, 101],
      [102, 999],
      [103, 103],
    ]);
  });
});
