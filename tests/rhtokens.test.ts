import { describe, expect, it } from "vitest";
import { NotCovered } from "../src/pine/not-covered";
import { route } from "../src/pine/provider";
import { pickPool, rhToken, RhTokenFeed, USDG, WETH, type GtPool } from "../src/pine/rhtokens";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 30, 12);
const AAPL = rhToken("AAPL")!;
const pool = (address: string, other: string, ageDays: number, volume24h: number, tokenIsBase = true): GtPool => ({
  address, dex: "uniswap-v3-robinhood", base: tokenIsBase ? AAPL.address : other, quote: tokenIsBase ? other : AAPL.address,
  createdAt: NOW - ageDays * DAY, volume24h,
});

describe("pickPool", () => {
  it("prefers USDG over WETH, then a pool with history, then volume; ignores stock and memecoin pairs", () => {
    const pools = [
      pool("spy-aapl", "0x117cc213", 50, 1_700_000),
      pool("new-usdg", USDG, 15, 958_000),
      pool("weth", WETH, 110, 990_000),
      pool("old-usdg", USDG, 95, 931_000),
      pool("old-usdg-small", USDG, 100, 128_000, false),
      pool("inu", "0x63ee32ac", 50, 74_000),
    ];
    expect(pickPool(pools, AAPL.address, NOW)?.address).toBe("old-usdg");
    expect(pickPool(pools.filter((p) => p.address !== "old-usdg" && p.address !== "old-usdg-small"), AAPL.address, NOW)?.address, "a young USDG pool still beats WETH").toBe("new-usdg");
    expect(pickPool([pools[0], pools[5]], AAPL.address, NOW), "no trusted quote token").toBeUndefined();
  });
});

describe("RhTokenFeed", () => {
  const H = 3_600_000;
  /** A fake GeckoTerminal: one pool, hourly candles back to `oldest`, newest first, close = 100. */
  function fake(oldest: number) {
    const calls: string[] = [];
    const get = async <T>(url: string): Promise<T> => {
      calls.push(url);
      if (url.includes("/pools?")) {
        return {
          data: [{
            attributes: { address: "0xPOOL", pool_created_at: "2026-07-27T00:00:00Z", volume_usd: { h24: "931480" } },
            relationships: { base_token: { data: { id: `robinhood_${AAPL.address}` } }, quote_token: { data: { id: `robinhood_${USDG}` } }, dex: { data: { id: "uniswap-v3-robinhood" } } },
          }],
        } as T;
      }
      const q = new URL(url).searchParams;
      const before = Number(q.get("before_timestamp")) * 1000;
      const limit = Number(q.get("limit"));
      const list: number[][] = [];
      for (let t = Math.floor((before - 1) / H) * H; t >= oldest && list.length < limit; t -= H) list.push([t / 1000, 100, 101, 99, 100, 5000]);
      return { data: { attributes: { ohlcv_list: list } } } as T;
    };
    return { get, calls };
  }

  it("prices the official token per share, from the chosen pool", async () => {
    const { get, calls } = fake(NOW - 30 * DAY);
    const { bars, pool: p, multiplier } = await new RhTokenFeed(get, 0, () => NOW).bars("aapl", "60", NOW - 2 * DAY, NOW);
    expect(p.address).toBe("0xpool");
    expect(calls[0]).toContain(`/tokens/${AAPL.address}/pools`);
    expect(calls[1]).toContain(`token=${AAPL.address}`);
    expect(multiplier).toBe(AAPL.multiplier);
    expect(bars.at(-1)!.close).toBeCloseTo(100 / AAPL.multiplier, 9);
    expect(bars.at(-1)!.openTime).toBe(NOW - H);
  });

  it("pages back for history once, then tops up only the newest bars", async () => {
    const { get, calls } = fake(NOW - 300 * DAY);
    let now = NOW;
    const feed = new RhTokenFeed(get, 0, () => now);
    const first = await feed.bars("AAPL", "60", NOW - 100 * DAY, NOW);
    expect(first.bars[0].openTime).toBeLessThanOrEqual(NOW - 100 * DAY);
    const history = calls.length - 1; // minus the pool lookup
    expect(history, "2,400 hourly bars take three 1,000-bar pages").toBe(3);
    now += 61_000; // past the 1-minute freshness window, inside the 30-minute pool cache
    const again = await feed.bars("AAPL", "60", NOW - 100 * DAY, now);
    expect(calls.length, "one top-up request").toBe(history + 2);
    expect(Number(new URL(calls.at(-1)!).searchParams.get("limit")), "asks only for the missing bars").toBeLessThanOrEqual(5);
    expect(again.bars.at(-1)!.openTime, "the bar that opened since").toBe(NOW);
  });

  it("reports a stock with no token as not covered, and backs off on a rate limit", async () => {
    await expect(new RhTokenFeed(fake(0).get, 0, () => NOW).bars("ZZZZ", "60", NOW - DAY, NOW)).rejects.toBeInstanceOf(NotCovered);
    const limited = new RhTokenFeed(async () => {
      throw new Error('429 https://api.geckoterminal.com/...: {"status":{"error_code":429}}');
    }, 0, () => NOW);
    await expect(limited.bars("AAPL", "60", NOW - DAY, NOW)).rejects.toThrow(/^GeckoTerminal rate limit/);
  });

  it("keeps serving held bars when a top-up fails", async () => {
    const f = fake(NOW - 10 * DAY);
    let now = NOW;
    let fail = false;
    const feed = new RhTokenFeed(async <T>(u: string) => (fail ? Promise.reject(new Error("503 down")) : f.get<T>(u)), 0, () => now);
    const held = (await feed.bars("AAPL", "60", NOW - DAY, NOW)).bars.length;
    fail = true;
    now += 5 * 60_000;
    expect((await feed.bars("AAPL", "60", NOW - DAY, now)).bars.length).toBe(held);
  });
});

describe("ROBINHOOD tickers", () => {
  it("route to the token feed", () => {
    expect(route("ROBINHOOD:AAPL")).toEqual({ kind: "rh-token", symbol: "AAPL" });
    expect(route("ROBINHOOD__nvda")).toEqual({ kind: "rh-token", symbol: "NVDA" });
  });
});
