import { afterEach, describe, expect, it, vi } from "vitest";
import { HL_RETRY_MS, PinechartProvider } from "../src/pine/provider";

const H = 3_600_000;
const candle = (t: number) => ({ t, T: t + H - 1, o: "1", h: "1", l: "1", c: "1", v: "1", n: 1 });

describe("Hyperliquid rate limits", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits and retries after HTTP 429 instead of returning an empty series", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return calls === 1 ? new Response("null", { status: 429 }) : new Response(JSON.stringify([candle(0), candle(H)]), { status: 200 });
    });
    const p = new PinechartProvider();
    const pending = p.getMarketData("HYPERLIQUID__RETRYTEST", "60", 2, 0, 2 * H);
    await vi.advanceTimersByTimeAsync(HL_RETRY_MS[0]);
    const bars = await pending;
    expect(calls).toBe(2);
    expect(bars.map((b) => b.close)).toEqual([1, 1]);
    expect(p.missingInputs()).toEqual([]);
  });

  it("gives up after the last retry and reports the input as missing", async () => {
    vi.useFakeTimers();
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      calls++;
      return new Response("null", { status: 429 });
    });
    const p = new PinechartProvider();
    const pending = p.getMarketData("HYPERLIQUID__RETRYTEST2", "60", 2, 0, 2 * H);
    await vi.advanceTimersByTimeAsync(HL_RETRY_MS.reduce((a, b) => a + b, 0));
    const bars = await pending;
    expect(calls).toBe(HL_RETRY_MS.length + 1);
    expect(bars.every((b) => Number.isNaN(b.close))).toBe(true);
    expect(p.missingInputs()[0].reason).toMatch(/429/);
  });
});
